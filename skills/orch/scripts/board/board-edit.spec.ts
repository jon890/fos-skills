// orch board 의 도움말, set(상태, 제목, 우선순위), 기능 폴더를 실제 진입점으로 본다. 준비 도구는 board-edit-world.ts 에 있다.
// 단계 편집은 board-edit-step.spec.ts, 보드 위치와 읽기, 삭제, 되돌리기, worker 줄은 board-edit-repo.spec.ts 가 본다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { repo, file, save, item, orchEnv } from '../../tests/helpers/board-edit-world.ts'

// 진입점을 띄우는 도우미는 파일마다 둔다. scripts/test-runner/check-subcommand-tests.ts 가 같은 파일 안의 호출만 하위 명령 확인으로 센다
const ENTRY = fileURLToPath(new URL('../../bin/orch.ts', import.meta.url))
function orch(args: string[], cwd = repo) {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'board', ...args], { cwd, env: orchEnv(), encoding: 'utf8', timeout: 15_000 })
  assert.ifError(done.error)
  return { code: done.status, out: done.stdout, err: done.stderr }
}
function ok(args: string[], output: string, cwd = repo) {
  const result = orch(args, cwd)
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, output + '\n')
  return result
}
function refused(args: string[], reason: RegExp, code = 1) {
  const before = readFileSync(file, 'utf8')
  const result = orch(args)
  assert.equal(result.code, code, JSON.stringify(result))
  assert.equal(result.out, '')
  assert.match(result.err, reason)
  assert.equal(readFileSync(file, 'utf8'), before)
}

test('도움말과 명령 표가 새 명령을 보이고 사용법 오류는 2 다', () => {
  save([item()])
  const help = orch(['--help'])
  assert.equal(help.code, 0, help.err)
  for (const verb of ['set', 'step', 'add-step', 'show']) assert.match(help.out, new RegExp(`orch board ${verb}`))
  for (const args of [
    ['set', 'x'],
    ['set', 'x', 'done', 'extra'],
    ['show'],
    ['show', 'x', 'extra'],
    ['step', 'x', 'one', 'done'],
    ['step', 'x', '9', 'text'],
    ['step', 'x', '9', 'done', '--on', '1 merge'],
    ['step', 'x', '9', 'auto', '조건'],
    ['step', 'x', '9', 'ask', '--on', '1 merge'],
    ['step', 'x', '9', 'plain', '조건'],
    ['step', 'x', '9', 'Auto'],
    ['step', 'x', '9', 'wait', 'a', 'b'],
    ['step', 'x', '9', 'wait', '조건', '--on', '1 merge'],
    ['add-step', 'x'],
    ['show', 'x', '--bad'],
  ]) {
    refused(args, /사용법/, 2)
  }
})
test('인자 오류는 그 동작의 사용법만 내고 다른 동작의 사용법은 내지 않는다', () => {
  save([item()])
  const result = orch(['set', 'x', 'done', 'extra'])
  assert.equal(result.code, 2, result.err)
  assert.match(result.err, /사용법:\norch board set /)
  assert.doesNotMatch(result.err, /orch board add-step|orch board pr-row|orch board check/)
})
test('- 로 시작하는 글은 번호를 붙여 다시 쓸 수 있게 안내한다', () => {
  save([item()])
  refused(['add-step', 'x', '- 하위 항목'], /단계 번호를 앞에 붙인다/, 2)
  ok(['add-step', 'x', '10. - 하위 항목'], 'BOARD-STEP-ADD x 10')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].details.at(-1).text, '10. - 하위 항목')
})

test('add-step 은 기능 단계로 읽지 못할 줄도 저장하되 단계 꼴로 고치라고 경고한다', () => {
  save([item()])
  const warned = ok(['add-step', 'x', '10. 구현 PR(파일 읽기)'], 'BOARD-STEP-ADD x 10')
  assert.match(warned.err, /STEP-FORM-WARN x 10: 기능 단계로 읽지 못하는 줄이다.*orch board step x 10 text/)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].details.at(-1).text, '10. 구현 PR(파일 읽기)')
  const clean = ok(['add-step', 'x', '11. [ask] 기능 implementation 2/3 (PR2 설명)'], 'BOARD-STEP-ADD x 11')
  assert.doesNotMatch(clean.err, /STEP-FORM-WARN/)
  assert.doesNotMatch(ok(['add-step', 'x', '12. PR 머지 확인'], 'BOARD-STEP-ADD x 12').err, /STEP-FORM-WARN/)
})

test('최대 단계보다 10 넘게 큰 번호로 시작하면 업무 번호 표기를 안내한다', () => {
  save([item()])
  refused(['add-step', 'x', '20. 검증'], /현재 최대 단계 번호 9/)
  refused(['add-step', 'x', '575. 업무 575 확인'], /업무 575/)
  refused(['step', 'x', '9', 'text', '575. 업무 575 확인'], /업무 575/)
  ok(['step', 'x', '9', 'text', '9. 업무 575 확인'], 'BOARD-STEP x 9 text')
  ok(['add-step', 'x', '19. 검증'], 'BOARD-STEP-ADD x 19')
  ok(['add-step', 'x', '업무 575 확인'], 'BOARD-STEP-ADD x 20')
})

test('set 은 상태만 바꾸고 없는 항목과 진행률 없는 doing 을 거절한다', () => {
  save([item(), item({ id: 'empty', status: 'wait', details: [] })])
  for (const state of ['decide', 'wait', 'done', 'doing']) ok(['set', 'x', state], `BOARD-SET x ${state}`)
  refused(['set', 'x', 'bad'], /decide.*doing.*wait.*done/)
  refused(['set', 'x', ''], /decide.*doing.*wait.*done/)
  refused(['set', 'missing', 'wait'], /항목이 없다/)
  refused(['set', '99', 'wait'], /항목이 없다/)
  refused(['set', 'empty', 'doing'], /진행률|단계/)
  const saved = readFileSync(file, 'utf8')
  assert.equal(saved, JSON.stringify(JSON.parse(saved), null, 1))
  assert.equal(JSON.parse(saved).items[0].title, '작업')
})
test('set --title 은 없는 항목을 만들고, 만들지 못한 거절과 없는 항목의 add-step 은 만드는 명령을 알린다', () => {
  save([item()])
  refused(['add-step', 'new', '1. 조사'], /항목이 없다[\s\S]*orch board set new wait --title "<제목>"/)
  refused(['set', 'new', 'wait'], /항목이 없다[\s\S]*--title 을 주면 만든다/)
  refused(['set', 'new', '--title', '새 일'], /status 가 필요하다[\s\S]*orch board set new wait --title "새 일"/)
  refused(['set', 'new', 'doing', '--title', '새 일'], /진행률이 필요하다[\s\S]*add-step new/)
  refused(['set', 'new', 'wait', '--title', ' '], /비지 않은 제목/, 2)
  ok(['set', 'new', 'wait', '--title', '새 일'], 'BOARD-SET new wait')
  ok(['add-step', 'new', '조사'], 'BOARD-STEP-ADD new 1')
  ok(['set', 'new', 'doing'], 'BOARD-SET new doing')
  // 있는 항목은 --title 로 제목만 바꾼다
  ok(['set', 'x', '--title', '바꾼 제목'], 'BOARD-SET x doing')
  const items = JSON.parse(readFileSync(file, 'utf8')).items
  assert.deepEqual(
    items.map((one: { id: string; title: string; status: string }) => [one.id, one.title, one.status]),
    [
      ['x', '바꾼 제목', 'doing'],
      ['new', '새 일', 'doing'],
    ],
  )
})

test('제목 없이 단계 없는 항목을 doing 으로 올리면 set 이 받지 않는 --next, --progress 대신 add-step 뒤 set 을 안내한다', () => {
  save([item(), item({ id: 'empty', status: 'wait', details: [] })])
  refused(['set', 'empty', 'doing'], /진행률이 필요하다[\s\S]*orch board add-step empty "<글>" 로 단계를 더한 뒤 orch board set empty doing/)
  assert.doesNotMatch(orch(['set', 'empty', 'doing']).err, /--next|--progress/)
  ok(['add-step', 'empty', '1. 구현'], 'BOARD-STEP-ADD empty 1')
  ok(['set', 'empty', 'doing'], 'BOARD-SET empty doing')
})

test('set 으로 우선순위를 정하거나 지우고 show 와 list 에서 읽는다', () => {
  save([item()])
  ok(['set', 'x', '--priority', '2'], 'BOARD-SET x doing')
  ok(['show', 'x'], 'BOARD x doing 1/2 우선순위 2\n9) 리뷰')
  ok(['list', '--status', 'doing'], 'BOARD x doing 1/2 작업 우선순위 2')
  const shown = orch(['show', 'x', '--json'])
  const listed = orch(['list', '--json'])
  assert.equal(shown.code, 0, shown.err)
  assert.equal(listed.code, 0, listed.err)
  assert.equal(JSON.parse(shown.out).priority, 2)
  assert.equal(JSON.parse(listed.out)[0].priority, 2)
  ok(['set', 'x', 'wait', '--priority=1'], 'BOARD-SET x wait')
  refused(['set', 'x', 'done', '--priority', '-1'], /--priority.*정수/)
  refused(['list', '--priority', '1'], /사용법/, 2)
  ok(['set', 'x', '--priority', 'none'], 'BOARD-SET x wait')
  ok(['list'], 'BOARD x wait 1/2 작업')
  assert.ok(!('priority' in JSON.parse(orch(['show', 'x', '--json']).out)))
})

test('기능 폴더와 저장소를 함께 적고 폴더를 바꾸거나 지울 수 있다', () => {
  const folder = 'docs/features/a'
  const other = 'docs/features/b'
  mkdirSync(join(repo, folder), { recursive: true })
  mkdirSync(join(repo, other), { recursive: true })
  ok(['set', 'x', 'wait', '--title', '기능', '--feature', folder], 'BOARD-SET x wait')
  ok(['get', 'x', 'feature'], folder)
  assert.equal(JSON.parse(orch(['show', 'x', '--json']).out)['feature-repo'], repo)
  ok(['set', 'x', '--feature', join(repo, other)], 'BOARD-SET x wait')
  ok(['get', 'x', 'feature'], other)
  ok(['set', 'x', '--feature', ''], 'BOARD-SET x wait')
  const result = orch(['get', 'x', 'feature'])
  assert.equal(result.code, 4, result.err)
  assert.equal(result.out, '')
})

test('항목이 가리키는 저장소에 있는 폴더만 기록하고 틀린 경로는 보드를 그대로 둔다', () => {
  const checkout = join(repo, 'other')
  const folder = 'docs/features/a'
  mkdirSync(join(checkout, folder), { recursive: true })
  mkdirSync(join(repo, 'only-here'))
  writeFileSync(join(checkout, 'file.md'), '')
  symlinkSync(join(repo, 'only-here'), join(checkout, 'outside'))
  save([item({ 'feature-repo': checkout })])
  ok(['set', 'x', '--feature', folder], 'BOARD-SET x doing')
  ok(['get', 'x', 'feature'], folder)
  assert.equal(JSON.parse(orch(['show', 'x', '--json']).out)['feature-repo'], checkout)
  for (const invalid of ['missing', 'file.md', '../only-here', 'outside']) {
    refused(['set', 'x', 'done', '--feature', invalid], /--feature 에는 기능 저장소 안에 있는 폴더/)
  }
  refused(['show', 'x', '--feature', folder], /사용법/, 2)
})

test('보드 저장소로 바로 쓰는 고침은 board.ts 가 거절하던 잘못된 입력을 사용법 오류 2 로 막고 보드를 고치지 않는다', () => {
  save([item()])
  const bad = [
    // 확인 붙이기: 0 번 단계, 빈 명령, 비어 있는 기대값, PR 번호가 아닌 값
    ['check', 'x', '0', '--command', 'gh pr view 1', '--expect', 'MERGED', '--pr', '1'],
    ['check', 'x', '1', '--command', ' ', '--expect', 'MERGED', '--pr', '1'],
    ['check', 'x', '1', '--command', 'gh pr view 1', '--expect', '', '--pr', '1'],
    ['check', 'x', '1', '--command', 'gh pr view 1', '--expect', 'MERGED', '--pr', 'abc'],
    // PR 줄: --detach 와 --move 는 PR 번호 하나이고 다른 고침과 함께 쓰지 않는다. --drop 은 --row-id 와만 쓴다
    ['pr-row', 'x', '1', '--detach', 'abc'],
    ['pr-row', 'x', '1', '--detach', '12', '--progress', '1/2'],
    ['pr-row', 'x', '1', '--drop'],
  ]
  for (const args of bad) refused(args, /사용법|check 에는|--detach, --move|--drop 은/, 2)
})
