// 실제 orch 진입점과 board.ts 를 임시 저장소에서 함께 실행한다.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ENTRY = fileURLToPath(new URL('../bin/orch.ts', import.meta.url))
const SCRIPTS = fileURLToPath(new URL('../scripts', import.meta.url))
let repo: string
let file: string
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'board-edit-')))
  file = join(repo, '.orch/board.json')
  git('init', '-q', '-b', 'main')
})
afterEach(() => rmSync(repo, { recursive: true, force: true }))

function save(items: unknown[], target = file) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ items }, null, 1))
}
function item(extra: Record<string, unknown> = {}) {
  return { id: 'x', status: 'doing', title: '작업', details: [{ text: '1. 구현', done: true }, { text: '9) 리뷰', done: false }, { text: '참고', done: false }], ...extra }
}
function orch(args: string[], cwd = repo) {
  const env: NodeJS.ProcessEnv = { ...process.env, ORCH_SCRIPTS_DIR: SCRIPTS, ORCA: join(repo, 'no-orca'), CLAUDE_CONFIG_DIR: join(repo, 'no-profile') }
  for (const key of ['ORCH_DIR', 'ORCH_CONTEXT', 'ORCH_OUTPUT', 'ORCH_ENTRY_HOP', 'BOARD_BIN']) delete env[key]
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ENTRY, 'board', ...args], { cwd, env, encoding: 'utf8', timeout: 15_000 })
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
function git(...args: string[]) {
  const done = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
}
function config(board: unknown) {
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ finish: { board } }))
}

test('도움말과 명령 표가 새 명령을 보이고 사용법 오류는 2 다', () => {
  save([item()])
  const help = orch(['--help'])
  assert.equal(help.code, 0, help.err)
  for (const verb of ['set', 'step', 'add-step', 'show']) assert.match(help.out, new RegExp(`orch board ${verb}`))
  for (const args of [['set', 'x'], ['set', 'x', 'done', 'extra'], ['show'], ['show', 'x', 'extra'], ['step', 'x', 'one', 'done'], ['step', 'x', '9', 'text'], ['step', 'x', '9', 'done', '--on', '1 merge'], ['step', 'x', '9', 'auto', '조건'], ['step', 'x', '9', 'ask', '--on', '1 merge'], ['step', 'x', '9', 'plain', '조건'], ['step', 'x', '9', 'Auto'], ['step', 'x', '9', 'wait', 'a', 'b'], ['step', 'x', '9', 'wait', '조건', '--on', '1 merge'], ['add-step', 'x'], ['show', 'x', '--bad']]) {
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
  assert.deepEqual(items.map((one: { id: string; title: string; status: string }) => [one.id, one.title, one.status]), [['x', '바꾼 제목', 'doing'], ['new', '새 일', 'doing']])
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

test('step 은 번호로 끝내기·되돌리기·글 수정을 하고 자동 상태 전환을 보인다', () => {
  save([item({ status: 'decide', details: [{ text: '1. 구현', done: true }, { text: '9) 리뷰', done: false }] })])
  ok(['step', 'x', '9', 'done'], 'BOARD-STEP x 9 done status=done')
  ok(['step', 'x', '9', 'undo'], 'BOARD-STEP x 9 undo')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].status, 'done')
  ok(['step', 'x', '1', 'text', '1. 바꾼 구현'], 'BOARD-STEP x 1 text')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].details[0].done, true)
  refused(['step', 'x', '4', 'done'], /4 번 단계가 없다.*1 9/)
  refused(['step', 'x', '9', 'text', '10. 다른 번호'], /9/)
  save([item({ details: ['9. 첫 줄', '9) 둘째 줄'] })])
  refused(['step', 'x', '9', 'done'], /둘 이상/)
  save([item({ details: ['9.붙임', '2 단계'] })])
  refused(['step', 'x', '9', 'done'], /있는 번호: 2/)
  ok(['step', 'x', '2', 'text', '2 바꾼 단계'], 'BOARD-STEP x 2 text')
})
test('step 은 번호 뒤 자동 진행 표시만 바꾸고 사건 단계와 끝냄 상태를 지킨다', () => {
  save([item({ details: [{ text: '1. [merge] 머지', done: false }, { text: '2. [auto] PR4 API (계획: x)', done: true }, { text: '3. 기획 답 (#665 merge)', done: false }] })])
  ok(['step', 'x', '2', 'ask'], 'BOARD-STEP x 2 ask')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items[0].details[1], { text: '2. [ask] PR4 API (계획: x)', done: true })
  ok(['step', 'x', '3', 'wait', '2026-11-10 19:00'], 'BOARD-STEP x 3 wait')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].details[2].text, '3. [wait: 2026-11-10 19:00] 기획 답 (#665 merge)')
  ok(['step', 'x', '3', 'plain'], 'BOARD-STEP x 3 plain')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].details[2].text, '3. 기획 답 (#665 merge)')
  ok(['step', 'x', '2', 'ask', '--full'], 'BOARD-STEP x 2 ask\n1. [merge] 머지\n✓ 2. [ask] PR4 API (계획: x)\n3. 기획 답 (#665 merge)')
  refused(['step', 'x', '1', 'auto'], /사건 단계/)
  refused(['step', 'x', '9', 'auto'], /9 번 단계가 없다.*1 2 3/)
  ok(['step', 'x', '3', 'wait'], 'BOARD-STEP x 3 wait')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].details[2].text, '3. [wait] 기획 답 (#665 merge)')
  refused(['step', 'x', '3', 'wait', ''], /조건/)
  refused(['step', 'x', '3', 'wait', 'x] [Auto'], /조건/)
  save([item({ details: ['1. 구현', '2. 머지'], stages: 'pr=1,merge=2' })])
  refused(['step', 'x', '2', 'auto'], /사건 단계/)
})
test('워크트리에서 부른 표시 변경도 주 checkout 의 보드를 고친다', () => {
  git('commit', '--allow-empty', '-qm', 'init')
  const wt = join(repo, 'wt')
  git('worktree', 'add', '-q', wt, '-b', 'wt-branch')
  save([item({ details: ['1. [auto] 구현 (계획: x)'] })])
  ok(['step', 'x', '1', 'ask'], 'BOARD-STEP x 1 ask', wt)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].details[0].text, '1. [ask] 구현 (계획: x)')
  assert.equal(existsSync(join(wt, '.orch/board.json')), false)
})
test('next 단계의 글과 추가를 같은 쪽에 반영하고 최대 번호 다음을 고른다', () => {
  save([item({ details: ['참고'], next: '1. 구현\n9. 머지' })])
  ok(['step', 'x', '9', 'text', '9. 머지 확인'], 'BOARD-STEP x 9 text')
  ok(['add-step', 'x', '리뷰 반영'], 'BOARD-STEP-ADD x 10')
  ok(['add-step', 'x', '12. 수동 번호'], 'BOARD-STEP-ADD x 12')
  const row = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.deepEqual(row.details, [{ text: '참고', done: false }])
  assert.equal(row.next.at(-1).text, '12. 수동 번호')
  refused(['add-step', 'x', '9. 중복'], /9/)
  ok(['set', 'x', 'done'], 'BOARD-SET x done')
  refused(['add-step', 'x', '추가'], /done/)
})
test('--on 꼬리표를 붙이고 교체하며 잘못된 값과 꼬리표 삭제를 거절한다', () => {
  save([item()])
  ok(['add-step', 'x', '머지', '--on', '#1455 merge'], 'BOARD-STEP-ADD x 10')
  ok(['step', 'x', '10', 'text', '10. 배포 (#1455 merge)', '--on', '1456 deploy'], 'BOARD-STEP x 10 text')
  let row = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.equal(row.details.at(-1).text, '10. 배포 (#1456 deploy)')
  refused(['step', 'x', '10', 'text', '10. 꼬리표 없음'], /꼬리표/)
  for (const event of ['abc merge', '1 bad', '0 merge', '01 merge']) refused(['add-step', 'x', '오류', '--on', event], /사건|PR|꼬리표/)
  save([item({ details: ['1. [merge] 머지'] })])
  refused(['step', 'x', '1', 'text', '1. 머지'], /꼬리표/)
  save([item({ progress: '1/3', stages: 'pr=1,merge=9' })])
  const warned = ok(['add-step', 'x', '배포', '--on', '2 deploy'], 'BOARD-STEP-ADD x 10')
  assert.match(warned.err, /progress/)
  assert.match(warned.err, /progress 값을 지우면 단계 수로 센다/)
  assert.match(warned.err, /stages/)
  row = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.equal(row.details.at(-1).done, false)
})
test('show 와 --full 은 진행률과 단계·참고 줄을 내고 보드를 쓰지 않는다', () => {
  save([item(), item({ id: 'empty', status: 'wait', details: [] }), item({ id: 'progress', progress: '7/8' })])
  const before = readFileSync(file, 'utf8')
  ok(['show', 'x'], 'BOARD x doing 1/2\n9) 리뷰')
  ok(['show', 'x', '--full'], 'BOARD x doing 1/2\n✓ 1. 구현\n9) 리뷰\n참고')
  ok(['show', 'empty'], 'BOARD empty wait 진행률 없음')
  ok(['show', 'progress'], 'BOARD progress doing 7/8\n9) 리뷰')
  refused(['show', 'missing'], /항목이 없다/)
  assert.equal(readFileSync(file, 'utf8'), before)
  ok(['step', 'x', '9', 'done', '--full'], 'BOARD-STEP x 9 done\n✓ 1. 구현\n✓ 9) 리뷰\n참고')
})
test('보드 파일이 없거나 숫자 id 항목이어도 없는 문자열 id 는 만들지 않는다', () => {
  const result = orch(['set', '99', 'wait'])
  assert.equal(result.code, 1, result.err)
  assert.match(result.err, /항목이 없다/)
  assert.equal(existsSync(file), false)
  save([item({ id: 99 })])
  refused(['show', '99'], /항목이 없다/)
})
test('워크트리 기본은 주 checkout, 명시 repo 는 그 작업 트리, 상대 board 는 주 checkout 이다', () => {
  git('commit', '-q', '--allow-empty', '-m', 'init')
  const wt = join(repo, 'worktree')
  git('worktree', 'add', '-q', '-b', 'feat/test', wt)
  save([item()])
  ok(['set', 'x', 'wait'], 'BOARD-SET x wait', wt)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].status, 'wait')
  assert.equal(existsSync(join(wt, '.orch/board.json')), false)
  save([item()], join(wt, '.orch/board.json'))
  ok(['set', 'x', 'done', '--repo', wt], 'BOARD-SET x done', wt)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].status, 'wait')
  save([item()], join(repo, 'explicit.json'))
  ok(['set', 'x', 'wait', '--board', 'explicit.json'], 'BOARD-SET x wait', wt)
  assert.equal(JSON.parse(readFileSync(join(repo, 'explicit.json'), 'utf8')).items[0].status, 'wait')
  config('chosen.json')
  save([item()], join(repo, 'chosen.json'))
  ok(['set', 'x', 'decide'], 'BOARD-SET x decide', wt)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].status, 'wait')
  assert.equal(JSON.parse(readFileSync(join(repo, 'chosen.json'), 'utf8')).items[0].status, 'decide')
})
test('깨진 설정은 기본 보드를 쓰지 않고 명시 보드는 설정보다 앞선다', () => {
  save([item()])
  config(42)
  refused(['set', 'x', 'wait'], /finish.board/, 2)
  ok(['set', 'x', 'wait', '--board', file], 'BOARD-SET x wait')
  writeFileSync(join(repo, '.orch/config.json'), '{broken')
  refused(['set', 'x', 'done'], /config|설정|JSON/, 2)
})

test('보드 읽기 명령은 값과 목록 및 JSON 을 출력한다', () => {
  save([item({ branch: 'feat/test', pr: 555 }), { id: 'blank', status: 'done', title: '' }])
  const before = readFileSync(file, 'utf8')
  ok(['get', 'x', 'branch'], 'feat/test')
  ok(['get', 'x', 'progress'], '1/2')
  assert.equal(orch(['get', 'blank', 'title']).code, 4)
  assert.equal(JSON.parse(orch(['get', 'blank', 'title', '--json']).out).value, null)
  assert.equal(JSON.parse(orch(['get', 'x', 'step', '9', '--json']).out).number, 9)
  ok(['list', '--status', 'done'], 'BOARD blank done 진행률 없음')
  assert.equal(JSON.parse(orch(['list', '--json']).out).length, 2)
  assert.deepEqual(JSON.parse(orch(['show', 'x', '--json']).out).unmatched, [])
  for (const args of [['get', 'x', 'foo'], ['get', 'x', 'step'], ['list', 'extra'], ['set', 'x', 'done', '--json']]) refused(args, /사용법/, 2)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('보드 삭제는 끝난 항목만 지우고 강제 삭제와 사본을 지원한다', () => {
  save([item(), { id: 'done', status: 'done' }, { id: 99, status: 'done' }])
  const before = readFileSync(file, 'utf8')
  refused(['del', 'x'], /지금 doing.*--force/)
  refused(['del', ''], /id 가 필요하다/)
  ok(['del', '--done'], 'BOARD-DEL done\nBOARD-DEL 99')
  assert.equal(readFileSync(`${file}.bak`, 'utf8'), before)
  ok(['del', '--done'], 'BOARD-NONE')
  ok(['del', 'x', '--force'], 'BOARD-DEL x')
  for (const args of [['del'], ['del', 'x', '--done'], ['del', '--done', '--force'], ['del', 'x', '--json']]) refused(args, /사용법/, 2)
})
test('#번호 와 머지 낱말이 있는데 --on 이 없으면 add-step 과 step text 가 경고하고 단계는 그대로 저장한다', () => {
  save([item()])
  const added = orch(['add-step', 'x', '릴리스 #481 반영'])
  assert.equal(added.code, 0, added.err)
  assert.match(added.err, /--event 가 없어 PR 이 머지돼도 자동으로 끝나지 않는다/)
  const edited = orch(['step', 'x', '9', 'text', '9) 머지 #481 확인'])
  assert.equal(edited.code, 0, edited.err)
  assert.match(edited.err, /9 번 단계 글에 #481/)
  const tagged = orch(['add-step', 'x', '릴리스 #481 확인', '--on', '481 release'])
  assert.equal(tagged.code, 0, tagged.err)
  assert.doesNotMatch(tagged.err, /--event 가 없어/)
})
test('단계가 progress 의 전체 값보다 많아지면 add-step 이 progress 를 지운다', () => {
  save([item({ progress: '1/2' })])
  const result = orch(['add-step', 'x', '리뷰 반영'])
  assert.equal(result.code, 0, result.err)
  assert.match(result.err, /progress 1\/2 를 지우고 단계 줄로 센다/)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].progress, undefined)
})

test('상태 없이 업무 칸을 넣고 고치고 지운다', () => {
  save([item({ status: 'wait' })])
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ board: { task: { adapter: 'dooray', web_url: 'https://x.dooray.com', project: 'P' } } }))
  const row = () => JSON.parse(readFileSync(file, 'utf8')).items[0]
  ok(['set', 'x', '--task-ref', '458'], 'BOARD-SET x wait'); assert.equal(row()['task-ref'], 'P/458')
  ok(['set', 'x', '--task', 'https://x/1'], 'BOARD-SET x wait'); assert.equal(row().task, 'https://x/1')
  ok(['set', 'x', '--task', ''], 'BOARD-SET x wait'); assert.equal(row().task, undefined); assert.equal(row()['task-ref'], 'P/458')
  ok(['set', 'x', 'done', '--task', 'https://x/2', '--task-ref', 'X/2'], 'BOARD-SET x done')
  refused(['set', 'missing', '--task', 'https://x/1'], /항목이 없다/)
  refused(['set', 'x', '--task', 'ftp://x'], /http/)
  refused(['show', 'x', '--task-ref', '1'], /사용법/, 2)
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ board: { task: {} } }))
  refused(['set', 'x', '--task-ref', '1'], /board.task/, 2)
})

test('clear-done 은 끝난 단계를 지우고 번호를 다시 매기며 띄운 기록을 새 단계 글로 잇는다', () => {
  save([
    { id: 'a', status: 'doing', title: '작업', details: [{ text: '1. 구현', done: true }, { text: '2. [auto] 검증 (#7 merge)', done: false }, { text: '3. 정리', done: false }] },
    { id: 'b', status: 'doing', details: [{ text: '1. 구현', done: false }] },
    { id: 'c', status: 'doing', progress: '17/18' },
  ])
  const launches = join(repo, '.orch/state/step-launches.jsonl')
  mkdirSync(dirname(launches), { recursive: true })
  writeFileSync(launches, JSON.stringify({ item: 'a', number: 2, step: '2. [auto] 검증', dispatch: 'ctx_1', branch: 'feat/a' }) + '\n')
  ok(['clear-done', 'a'], 'BOARD-CLEAR a 1 0/2')
  const rows = readFileSync(launches, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(rows.slice(1).map(({ at, ...rest }) => (assert.ok(at), rest)), [{ item: 'a', number: 1, step: '1. [auto] 검증', dispatch: 'ctx_1', branch: 'feat/a' }])
  ok(['show', 'a'], 'BOARD a doing 0/2\n1. [auto] 검증 (#7 merge)\n2. 정리')
  const none = orch(['clear-done', 'b'])
  assert.equal(none.code, 0); assert.equal(none.out, 'BOARD-NONE\n'); assert.match(none.err, /b: 끝난 단계가 없다/)
  ok(['clear-done', '--all'], 'BOARD-CLEAR c 17 0/1')
  ok(['clear-done', '--all'], 'BOARD-NONE')
  for (const args of [['clear-done'], ['clear-done', 'a', '--all'], ['clear-done', 'a', 'b'], ['clear-done', 'a', '--json'], ['del', 'a', '--all']]) refused(args, /사용법/, 2)
})

test('clear-done 은 열린 단계 승인이 있는 항목의 번호를 바꾸지 않는다', () => {
  const steps = () => [{ text: '1. 구현', done: true }, { text: '2. [ask] 배포', done: false }]
  save([{ id: 'a', status: 'doing', details: steps() }, { id: 'b', status: 'doing', details: steps() }])
  const approvals = join(repo, '.orch/state/approvals.json')
  mkdirSync(dirname(approvals), { recursive: true })
  const entry = { id: 'step-a-2', version: 1, kind: 'step', title: '배포', state: 'open', run: 'R', terminal: null, preview: null, item: 'a', step: 2, then: null, real: null, command: null, createdAt: '2026-11-21T00:00:00Z', closedAt: null, press: null, note: null, reason: null }
  writeFileSync(approvals, JSON.stringify({ seq: 1, entries: [entry] }))
  refused(['clear-done', 'a'], /열린 단계 승인/)
  const all = orch(['clear-done', '--all'])
  assert.equal(all.code, 0, all.err); assert.equal(all.out, 'BOARD-CLEAR b 1 0/1\n'); assert.match(all.err, /a: 열린 단계 승인이 있다/)
  ok(['show', 'a', '--full'], 'BOARD a doing 1/2\n✓ 1. 구현\n2. [ask] 배포')
})

test('orch board undo 는 마지막 자동 반영을 되돌리고, 되돌릴 것이 없으면 이유와 함께 1 로 끝낸다', () => {
  save([{ id: 'x', status: 'doing', title: '작업', pr: 5, details: [{ text: '1. 구현', done: false }, { text: '2. 확인', done: false }] }])
  const board = fileURLToPath(new URL('../../../extensions/work-board/bin/board.ts', import.meta.url))
  const marked = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', board, 'step', 'x', '1', '--auto', 'merge:5', '--file', file], { encoding: 'utf8' })
  assert.equal(marked.status, 0, marked.stderr)
  ok(['undo', 'x'], 'BOARD-UNDO x merge PR #5')
  const saved = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.equal(saved.details[0].done, false)
  assert.deepEqual(saved['auto-undone'], ['5'])
  const refused = orch(['undo', 'x'])
  assert.equal(refused.code, 1)
  assert.match(refused.out, /^BOARD-UNDO-REFUSED x: 되돌릴 자동 반영이 없다/)
})
test('orch board worker-dismiss 는 끊김 줄만 끝남으로 접고, 끊김이 아닌 줄과 없는 줄, dispatch 없는 줄, 보고로 세어지는 줄은 거절한다', () => {
  const row = (worktree: string, dispatch: string | null, status: string) => ({ role: 'impl', dispatch, worktree, branch: 'feat/a', pr: null, status, at: '2026-11-23T10:00:00+09:00', endedAt: status === 'working' ? null : '2026-11-23T11:00:00+09:00' })
  save([
    item({ worktree: 'w-live', workers: [row('w-lost', 'd-lost', 'lost'), row('w-nodispatch', null, 'lost'), row('w-live', 'd-live', 'working'), row('w-done', 'd-done', 'done'), { ...row('w-feature', 'd-feature', 'lost'), 'feature-report': 'pending' }, { ...row('w-review', 'd-review', 'lost'), role: 'review' }] }),
    { id: 'report', status: 'doing', title: '보고', details: [{ text: '1. 보고 받기(worker_done)', done: false }], workers: [row('w-report', 'd-report', 'lost')] },
  ])
  // dispatch 로 고르면 그 줄만 끝남이 되고, 대표 칸은 다른 작업 중 줄의 워크트리로 남는다
  ok(['worker-dismiss', 'x', 'd-lost'], 'BOARD-DISMISS x w-lost d-lost')
  const saved = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.deepEqual(saved.workers.map((r: { worktree: string; status: string }) => [r.worktree, r.status]), [['w-lost', 'done'], ['w-nodispatch', 'lost'], ['w-live', 'working'], ['w-done', 'done'], ['w-feature', 'lost'], ['w-review', 'lost']])
  assert.equal(saved.worktree, 'w-live')
  assert.equal(saved.status, 'doing')
  const before = readFileSync(file, 'utf8')
  for (const [args, reason] of [
    [['worker-dismiss', 'x', 'd-live'], /^BOARD-DISMISS-REFUSED x: w-live 줄은 끊김이 아니다\(working\)/],
    [['worker-dismiss', 'x', 'w-done'], /^BOARD-DISMISS-REFUSED x: w-done 줄은 끊김이 아니다\(done\)/],
    // dispatch 가 없는 줄은 접으면 보드 명령이 배정 시각을 덮어 최신 담당 줄로 보이므로 거절한다
    [['worker-dismiss', 'x', 'w-nodispatch'], /^BOARD-DISMISS-REFUSED x: w-nodispatch 줄에 dispatch 가 없어/],
    [['worker-dismiss', 'x', 'nothing'], /^BOARD-DISMISS-REFUSED x: nothing 의 worker 줄이 없다/],
    [['worker-dismiss', 'none', 'd-lost'], /^BOARD-DISMISS-REFUSED none: 항목이 없다/],
    [['worker-dismiss', 'report', 'd-report'], /^BOARD-DISMISS-REFUSED report: 접으면 보고나 리뷰 완료로 세어지는 줄이다/],
    [['worker-dismiss', 'x', 'w-feature'], /^BOARD-DISMISS-REFUSED x: 접으면 보고나 리뷰 완료로 세어지는 줄이다/],
    [['worker-dismiss', 'x', 'w-review'], /^BOARD-DISMISS-REFUSED x: 접으면 보고나 리뷰 완료로 세어지는 줄이다/],
  ] as const) {
    const result = orch([...args])
    assert.equal(result.code, 1, JSON.stringify(result))
    assert.match(result.out, reason)
  }
  assert.equal(readFileSync(file, 'utf8'), before)
  for (const args of [['worker-dismiss', 'x'], ['worker-dismiss', 'x', 'd-lost', 'extra'], ['worker-dismiss', 'x', 'd-lost', '--json']]) refused(args, /사용법/, 2)
})

test('orch board worker-dismiss 는 작업 중 줄이 없어도 항목의 대표 워크트리와 브랜치를 옛 줄로 바꾸지 않는다', () => {
  save([item({ worktree: 'current', branch: 'feat/current', workers: [
    { role: 'impl', dispatch: 'd-old', worktree: 'old', branch: 'feat/old', pr: null, status: 'lost', at: '2026-11-23T10:00:00+09:00', endedAt: '2026-11-23T11:00:00+09:00' },
    { role: 'impl', dispatch: 'd-current', worktree: 'current', branch: 'feat/current', pr: null, status: 'done', at: '2026-12-01T10:00:00+09:00', endedAt: '2026-12-01T11:00:00+09:00' },
  ] })])
  ok(['worker-dismiss', 'x', 'd-old'], 'BOARD-DISMISS x old d-old')
  const saved = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.equal(saved.worktree, 'current')
  assert.equal(saved.branch, 'feat/current')
  assert.equal(saved.workers[0].status, 'done')
  assert.equal(saved.workers[0].at, '2026-11-23T10:00:00+09:00')
})

test('orch board check 는 배포 뒤 확인을 붙이고 show 와 list --full 에 보이며, 루프가 돌리지 않을 명령은 경고하고 저장한다', () => {
  mkdirSync(join(repo, '.orch'), { recursive: true })
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ worker: { readonly_tools: ['curl'] } }))
  save([item({ details: [{ text: '1. 구현', done: true }, { text: '2. [wait] 배포 뒤 확인', done: false }] })])
  const attached = orch(['check', 'x', '2', '--command', 'gh pr view 12 --json state', '--expect', 'MERGED', '--pr', '12'])
  assert.equal(attached.code, 0, attached.err)
  assert.equal(attached.out, 'BOARD-CHECK x 2 PR #12\n')
  assert.doesNotMatch(attached.err, /CHECK-WARN/)
  ok(['show', 'x'], 'BOARD x doing 1/2\n2. [wait] 배포 뒤 확인  [확인: gh pr view 12 --json state → MERGED]')
  const listed = orch(['list', '--full'])
  assert.match(listed.out, /^2\. \[wait\] 배포 뒤 확인 {2}\[확인: gh pr view 12 --json state → MERGED\]$/m)
  const warned = orch(['check', 'x', '2', '--command', 'gh pr view 12 | grep MERGED', '--expect', 'MERGED', '--pr', '12'])
  assert.equal(warned.code, 0, warned.err)
  assert.match(warned.err, /^CHECK-WARN x 2: 셸 연결\(파이프\)/m)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].checks[0].run, 'gh pr view 12 | grep MERGED')
  const tool = orch(['check', 'x', '2', '--command', 'curl -s https://example.test', '--expect', 'ok', '--pr', '12'])
  assert.doesNotMatch(tool.err, /CHECK-WARN/)
  ok(['check', 'x', '2', '--clear'], 'BOARD-CHECK-CLEAR x 2')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].checks, undefined)
  for (const args of [['check', 'x', '2'], ['check', 'x', '2', '--command', 'gh pr view 1', '--expect', 'x'], ['check', 'x', '2', '--clear', '--pr', '1'], ['show', 'x', '--command', 'x']]) {
    assert.equal(orch(args).code, 2, args.join(' '))
  }
})

test('orch board pr-row 는 PR 줄의 진행 문구와 기다림을 따로 고치고 빈 글로 지우며, worker 를 그 줄에 배정한다', () => {
  const row = (id: string, number: number | null, name: string, extra: Record<string, unknown> = {}) => ({ id, number, name, requirements: [], after: [], status: '계획 전', prs: [], ...extra })
  save([item({ workers: [{ worktree: 'w1', status: 'working', dispatch: 'd1', pr: '#31', 'pr-row-lost': true }],
    'pr-rows': [row('r1', 1, '저장'), row('r2', 2, '화면', { after: ['r1'], status: '차례 전', wait: 'PR1 머지' }), row('r9', null, '옛 줄', { was: 3, status: '리뷰 대기', open: { status: '리뷰 대기' }, prs: [{ repo: '', number: 102 }] })] })])
  ok(['pr-row', 'x', '1', '--progress', '토큰 저장 구현 끝'], 'BOARD-PR-ROW x PR1 저장 · 토큰 저장 구현 끝')
  ok(['pr-row', 'x', '1', '--wait', '배포 뒤 확인'], 'BOARD-PR-ROW x PR1 저장 · 토큰 저장 구현 끝 · 기다림: 배포 뒤 확인')
  // 한 칸만 지우면 다른 칸은 남는다
  ok(['pr-row', 'x', '1', '--progress', ''], 'BOARD-PR-ROW x PR1 저장 · 계획 전 · 기다림: 배포 뒤 확인')
  ok(['pr-row', 'x', '--row-id', 'r9', '--wait', '닫을지 확인'], 'BOARD-PR-ROW x 옛 줄 #102 · 리뷰 대기 · 기다림: 닫을지 확인')
  // 배정하면 worker 의 PR 이 줄에 걸리고 배정이 풀렸다는 표시가 지워진다
  ok(['pr-row', 'x', '1', '--wait', '', '--assign', 'w1'], 'BOARD-PR-ROW x PR1 저장 #31 · 작업 중')
  const saved = JSON.parse(readFileSync(file, 'utf8')).items[0]
  assert.deepEqual([saved.workers[0]['pr-row'], saved.workers[0]['pr-row-lost']], ['r1', undefined])
  refused(['pr-row', 'x', '7', '--wait', '없는 줄'], /PR 줄/)
  // 표에서 빠진 줄의 PR 을 닫은 뒤에는 그 줄을 치운다. 표에 있는 줄은 치우지 않는다
  refused(['pr-row', 'x', '1', '--drop'], /사용법|row-id/, 2)
  ok(['pr-row', 'x', '--row-id', 'r9', '--drop'], 'BOARD-PR-ROW x dropped 옛 줄 #102 · 리뷰 대기 · 기다림: 닫을지 확인')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).items[0]['pr-rows'].map((one: { id: string }) => one.id), ['r1', 'r2'])
  refused(['pr-row', 'x', '1'], /사용법/, 2)
  refused(['step', 'x', '9', 'done', '--wait', '다른 명령'], /사용법/, 2)
})
