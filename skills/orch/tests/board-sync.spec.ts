// board-sync.ts 를 임시 보드, 가짜 gh, 저장소의 실제 extensions/work-board/bin/board.ts 로 돌려 본다. GitHub 에는 닿지 않는다.
//
// 가짜 gh 는 --repo 로 준 폴더의 state.json 에서 PR 번호의 상태를 읽는다. 없는 번호는 조회 실패다.
// 값이 문자열이면 그 상태이고 draft 는 아니다. `{state, isDraft}` 객체면 그 JSON 을 그대로 낸다.
// BOARD_BIN 을 주지 않으므로 기본 보드 명령(extensions/work-board/bin/board.ts)이 항목을 고친다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeNodeBin } from './fixtures/merge-queue-fakes.ts'
import { scriptServer } from './fixtures/script-server.ts'
import { run as editBoard } from '../../../extensions/work-board/tests/board-run.ts'

const SCRIPT = fileURLToPath(new URL('../scripts/board/board-sync.ts', import.meta.url))
// 호출은 파일마다 하나 띄운 서버에서 돈다. 진입점 계약(인자 오류, 종료 코드, 출력)을 보는 테스트만 spawn 으로 실제 실행한다
const server = scriptServer(fileURLToPath(new URL('./fixtures/board-sync-run.ts', import.meta.url)))

// 배포 확인의 조회: \`pr view N --json mergeCommit\` 은 state['merge:N'], \`run list\` 는 state.runs 를 낸다.
// 마지막 PR 판정의 조회: \`pr view N --json title,headRefName\` 은 state['info:N'], 열린 PR 목록(\`--json number,title\`)은 state.open,
// \`--head B\` 목록은 state.list 에서 그 브랜치의 행만 낸다. 그 밖의 목록은 state.list 이고 state.listFails 면 목록 조회가 모두 실패한다
const FAKE_GH = `const fs = require('node:fs')
const state = JSON.parse(fs.readFileSync('state.json', 'utf8'))
const args = process.argv.slice(2)
const say = (value) => fs.writeSync(1, (typeof value === 'string' ? value : JSON.stringify(value)) + '\\n')
const head = args.includes('--head') ? args[args.indexOf('--head') + 1] : null
if (args[0] === 'run' && args[1] === 'list') say(state.runs || [])
else if (args[1] === 'view' && args.includes('body,headRefOid,headRefName')) {
  if (state.evidenceFails) process.exit(1)
  say(state['evidence:' + args[2]] || {})
}
else if (args[1] === 'view' && args.includes('mergeCommit')) {
  if (!state['merge:' + args[2]]) process.exit(1)
  say(state['merge:' + args[2]])
} else if (args[1] === 'view' && args.some((arg) => arg.startsWith('title,headRefName'))) {
  if (!state['info:' + args[2]]) process.exit(1)
  say(state['info:' + args[2]])
} else if (args[1] === 'view' && args.includes('files')) say(state['files:' + args[2]] || {})
else if (args[0] === 'pr' && args[1] === 'view' && args[2] in state) say(state[args[2]])
else if (args[1] === 'list' && args.includes('number,title,headRefName')) say(state.open || [])
else if (args[1] === 'list' && state.listFails) process.exit(1)
else if (args[1] === 'list' && head !== null) say((state.list || []).filter((pr) => pr.headRefName === head))
else if (args[1] === 'list') say(state.list || [])
else process.exit(1)
`

// worker-show 는 state.dispatches 의 {dispatch id: 상태} 로 답한다. 없는 dispatch 는 조회 실패다
const FAKE_ORCA = `const fs = require('node:fs')
const state = JSON.parse(fs.readFileSync('state.json', 'utf8'))
const args = process.argv.slice(2)
const say = (value) => fs.writeSync(1, JSON.stringify(value) + '\\n')
if (args.includes('worker-show')) {
  const id = args[args.indexOf('--dispatch') + 1]
  const status = (state.dispatches || {})[id]
  if (status === undefined) { say({ ok: false, error: { code: 'dispatch_not_found', message: 'Dispatch ' + id + ' was not found.' } }); process.exit(1) }
  say({ ok: true, result: { dispatch: { id, status } } })
} else process.exit(3)
`

type Json = Record<string, unknown>
type Result = { code: number | null; stdout: string; stderr: string }

let bindir: string
before(() => {
  bindir = realpathSync(mkdtempSync(join(tmpdir(), 'board-sync-bin-')))
  writeNodeBin(bindir, 'gh', FAKE_GH)
  writeNodeBin(bindir, 'orca', FAKE_ORCA)
})
after(() => rmSync(bindir, { recursive: true, force: true }))

let tmp: string
let board: string
let states: Record<string, unknown>
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'board-sync-')))
  board = join(tmp, 'board.json')
  states = {}
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function run(args: string[], opts: { env?: Record<string, string>; spawn?: boolean } = {}): Result {
  // shim 은 PATH 의 node 를 부른다. 이 테스트를 도는 node 를 앞에 둔다
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter), GH: join(bindir, 'gh'), ORCA: join(bindir, 'orca'), ...opts.env }
  if (!opts.env?.BOARD_BIN) delete env.BOARD_BIN
  if (!opts.spawn) return server.call(args, { env, cwd: tmp })
  const argv = [process.execPath, '--disable-warning=ExperimentalWarning', SCRIPT]
  const done = spawnSync(argv[0], [...argv.slice(1), ...args], { env, cwd: tmp, encoding: 'utf8' })
  return { code: done.status, stdout: done.stdout, stderr: done.stderr }
}

// 설계 머지의 머지 커밋을 만든다. 보드 맞추기가 그 커밋의 설계 문서에서 PR 나눔 표를 읽는다(lib/design-table.ts).
// files 는 { 경로: 글 } 이고, 비우면 설계 문서가 없는 커밋이라 표가 없는 것으로 읽힌다
function mergeCommit(pr: string, files: Record<string, string> = {}): string {
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  if (!existsSync(join(tmp, '.git'))) git('init', '-q')
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, file)), { recursive: true })
    writeFileSync(join(tmp, file), text)
    git('add', file)
  }
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', `merge ${pr}`)
  const oid = git('rev-parse', 'HEAD')
  states[`merge:${pr}`] = { mergeCommit: { oid } }
  return oid
}

// 보드를 쓰고 동기화한 뒤 종료 코드와 id 별 항목을 낸다
function sync(items: Json[], extra: string[] = [], opts: { boardBin?: string; env?: Record<string, string>; spawn?: boolean } = {}): { code: number | null; board: Record<string, Json>; result: Result } {
  writeFileSync(join(tmp, 'state.json'), JSON.stringify(states))
  writeFileSync(board, JSON.stringify({ items }))
  const result = run(['--board', board, '--repo', tmp, ...extra, ...(opts.boardBin ? ['--board-bin', opts.boardBin] : [])], { env: opts.env, spawn: opts.spawn })
  return { code: result.code, board: load(), result }
}

function load(): Record<string, Json> {
  const items = (JSON.parse(readFileSync(board, 'utf8')) as { items: Json[] }).items
  return Object.fromEntries(items.map((item) => [String(item.id), item]))
}

const step = (text: string, done: boolean): Json => ({ text, done })

const worker = (role: string, worktree: string, dispatch: string, extra = {}) => ({ role, worktree, dispatch, branch: 'feat/a', pr: null, at: '2026-01-01', status: 'working', endedAt: null, ...extra })

test('PR 없는 보고 단계는 담당 worker 의 완료를 받으면 끝난다', () => {
  mkdirSync(join(tmp, 'report'))
  const report = { id: 'measure', status: 'doing', worktree: 'report', branch: 'feat/a', details: [step('1. 보고 받기(worker_done)', false)],
    workers: [worker('impl', 'report', 'd1'), worker('review', 'review', 'd2')] }
  const waiting = sync([report], ['--worker-ends', '{"d2":"done"}'])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.deepEqual(waiting.board.measure.details, report.details)
  const completed = sync([report], ['--worker-ends', '{"d1":"done"}'])
  assert.equal(completed.code, 0, completed.result.stderr)
  assert.deepEqual(completed.board.measure.details, [step('1. 보고 받기(worker_done)', true)])
  assert.equal(completed.board.measure.status, 'done')
})

test('worker_done 의 steps= 는 그 dispatch 의 항목 단계를 끝내고, 번호 없는 보고는 todo-steps 가 가리키는 남은 단계만 끝낸다', () => {
  const todo = { id: 'survey', status: 'doing', details: [step('1. 회차를 돌린다', false), step('2. 결과를 비교한다', false), step('3. 보고한다', false)],
    workers: [worker('impl', 'survey', 'd1', { 'todo-steps': '1=1,2=2,3=3' }), worker('review', 'review', 'd2')] }
  // 다른 dispatch 의 보고와 리뷰 줄의 보고는 단계를 끝내지 않는다
  const other = sync([todo], ['--worker-steps', JSON.stringify({ d9: { steps: [1], noPr: true }, d2: { steps: [1], noPr: true } })])
  assert.equal(other.code, 0, other.result.stderr)
  assert.deepEqual(other.board.survey.details, todo.details)
  const some = sync([todo], ['--worker-steps', JSON.stringify({ d1: { steps: [1, 2, 7], noPr: true } })])
  assert.equal(some.code, 0, some.result.stderr)
  assert.deepEqual((some.board.survey.details as Json[]).map((d) => d.done), [true, true, false])
  assert.equal(some.board.survey.status, 'doing')
  assert.match(some.result.stdout, /할 일 7 의 단계가 없어 건너뛴다/)
  const all = sync([some.board.survey], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(all.code, 0, all.result.stderr)
  assert.deepEqual((all.board.survey.details as Json[]).map((d) => d.done), [true, true, true])
  assert.equal(all.board.survey.status, 'done')
  // 맡은 단계가 보고 받기 한 줄이면 번호 없는 보고로 그 줄을 끝내고 항목을 done 으로 둔다
  const legacy = sync([{ ...todo, details: [step('1. 보고 받기(worker_done)', false)] }], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(legacy.code, 0, legacy.result.stderr)
  assert.equal(legacy.board.survey.status, 'done')
})

test('PR 이 있는 일의 steps= 는 할 일 번호와 단계의 짝이 없어 보드 단계를 끝내지 않는다', () => {
  // 할 일(1. 구현, 2. 테스트)과 보드 단계(1. PR 머지, 2. 사람의 운영 확인)는 번호가 같아도 다른 일이다
  const item = { id: 'feat', status: 'doing', stages: 'merge=1', details: [step('1. PR 머지', false), step('2. 사람의 운영 확인', false)],
    workers: [worker('impl', 'feat', 'd1')] }
  const got = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: [1, 2], noPr: false } })])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.feat.details, item.details)
  assert.equal(got.board.feat.status, 'doing')
  // 번호 없는 보고는 PR 이 있는 일의 단계를 끝내지 않는다
  const none = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: false } })])
  assert.equal(none.code, 0, none.result.stderr)
  assert.deepEqual(none.board.feat.details, item.details)
})

test('번호 없는 worker_done 은 사건 단계를 끝내지 않고, 짝이 없으면 일반 단계도 끝내지 않는다', () => {
  states = { '7': 'OPEN' }
  const item = { id: 'tagged', status: 'doing', details: [step('1. PR 기다림 (#7 merge)', false), step('2. [merge] 머지', false), step('3. 조사', false)],
    workers: [worker('impl', 'tagged', 'd1')] }
  const got = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual((got.board.tagged.details as Json[]).map((d) => d.done), [false, false, false])
  assert.equal(got.board.tagged.status, 'doing')
  const owned = sync([{ ...item, workers: [worker('impl', 'tagged', 'd1', { 'todo-steps': '1=3' })] }], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(owned.code, 0, owned.result.stderr)
  assert.deepEqual((owned.board.tagged.details as Json[]).map((d) => d.done), [false, false, true])
  assert.equal(owned.board.tagged.status, 'doing')
})

test('다시 연 항목은 담당 줄의 todo-steps 로 할 일 번호를 단계 번호로 옮기고, 같은 보고가 다시 와도 결과가 같다', () => {
  // 첫 문장이 같은 할 일 둘(2, 3 단계)도 글이 아니라 번호 짝으로 구분한다
  const item = { id: 'again', status: 'doing', details: [step('1. 결과를 비교한다', true), step('2. 결과를 비교한다', false), step('3. 결과를 비교한다', false)],
    workers: [worker('impl', 'again', 'd1', { 'todo-steps': '1=2,2=3' })] }
  const first = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: [1], noPr: true } })])
  assert.equal(first.code, 0, first.result.stderr)
  assert.deepEqual((first.board.again.details as Json[]).map((d) => d.done), [true, true, false])
  const repeat = sync([first.board.again], ['--worker-steps', JSON.stringify({ d1: { steps: [1], noPr: true } })])
  assert.equal(repeat.code, 0, repeat.result.stderr)
  assert.deepEqual((repeat.board.again.details as Json[]).map((d) => d.done), [true, true, false])
  assert.equal(repeat.board.again.status, 'doing')
  // 짝에 없는 할 일 번호는 건너뛴다
  const missing = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: [3], noPr: true } })])
  assert.deepEqual(missing.board.again.details, item.details)
  assert.match(missing.result.stdout, /할 일 3 의 단계가 없어 건너뛴다/)
  const both = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: [1, 2], noPr: true } })])
  assert.equal(both.code, 0, both.result.stderr)
  assert.equal(both.board.again.status, 'done')
})

test('다시 연 항목에서 앞 담당자의 옛 보고는 새 담당자의 단계를 끝내지 않는다', () => {
  const item = { id: 'reopen', status: 'doing', details: [step('1. 옛 조사', true), step('2. 새 조사', false)],
    workers: [worker('impl', 'old', 'd0', { status: 'done', at: '2026-01-01' }), worker('follow', 'reopen', 'd1', { at: '2026-01-02' })] }
  const old = sync([item], ['--worker-steps', JSON.stringify({ d0: { steps: null, noPr: true } })])
  assert.equal(old.code, 0, old.result.stderr)
  assert.deepEqual(old.board.reopen.details, item.details)
  assert.equal(old.board.reopen.status, 'doing')
  const fresh = sync([item], ['--worker-steps', JSON.stringify({ d0: { steps: null, noPr: true }, d1: { steps: null, noPr: true } })])
  assert.equal(fresh.code, 0, fresh.result.stderr)
  assert.deepEqual((fresh.board.reopen.details as Json[]).map((d) => d.done), [true, false])
  assert.equal(fresh.board.reopen.status, 'doing')
  const owned = sync([{ ...item, workers: [item.workers[0], worker('follow', 'reopen', 'd1', { at: '2026-01-02', 'todo-steps': '1=2' })] }], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(owned.code, 0, owned.result.stderr)
  assert.deepEqual((owned.board.reopen.details as Json[]).map((d) => d.done), [true, true])
  assert.equal(owned.board.reopen.status, 'done')
})

test('조사만 맡은 worker 의 번호 없는 보고는 그 단계만 끝내고 항목을 doing 으로 둔다', () => {
  const details = [1, 2, 3, 4, 5, 6, 7].map((number) => step(`${number}. 단계 ${number}`, false))
  const item = { id: 'invest', status: 'doing', details, workers: [worker('impl', 'invest', 'd1', { 'todo-steps': '2=2' })] }
  const got = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual((got.board.invest.details as Json[]).map((d) => d.done), [false, true, false, false, false, false, false])
  assert.equal(got.board.invest.status, 'doing')
})

test('짝이 없는 번호 없는 보고는 일반 단계를 끝내지 않고, 담당 worker 완료는 보고 받기 한 줄만 끝낸다', () => {
  const item = { id: 'plain', status: 'doing', details: [step('1. 조사', false), step('2. 정리', false), step('3. 보고 받기(worker_done)', false)],
    workers: [worker('impl', 'plain', 'd1')] }
  const none = sync([item], ['--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(none.code, 0, none.result.stderr)
  assert.deepEqual((none.board.plain.details as Json[]).map((d) => d.done), [false, false, false])
  assert.equal(none.board.plain.status, 'doing')
  const reported = sync([item], ['--worker-ends', '{"d1":"done"}', '--worker-steps', JSON.stringify({ d1: { steps: null, noPr: true } })])
  assert.equal(reported.code, 0, reported.result.stderr)
  assert.deepEqual((reported.board.plain.details as Json[]).map((d) => d.done), [false, false, true])
  assert.equal(reported.board.plain.status, 'doing')
})

test('잘못된 --worker-steps 는 사용법 오류다', () => {
  for (const value of ['[]', '{"d1":{"steps":[0],"noPr":true}}', '{"d1":{"steps":null}}', 'x']) {
    assert.equal(sync([], ['--worker-steps', value]).code, 2, value)
  }
})

test('「PR 머지」 한 줄 항목은 열린 PR 의 번호를 줄에 적고 끝내지 않는다. 옛 두 줄 항목은 [pr] 단계를 끝낸다', () => {
  states = { '7': 'OPEN', '8': 'OPEN' }
  const one = { id: 'one', status: 'doing', pr: 7, stages: 'merge=1', details: [step('1. PR 머지', false)] }
  const two = { id: 'two', status: 'doing', pr: 8, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)] }
  const got = sync([one, two])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(got.board.one.details, [step('1. PR #7 머지', false)])
  assert.deepEqual(got.board.two.details, [step('1. PR', true), step('2. 머지', false)])
  // 번호를 적으면 줄 규칙(본문 80자)을 넘는 줄은 그대로 두고 동기화를 멈추지 않는다
  const long = { id: 'long', status: 'doing', pr: 7, stages: 'merge=1', details: [step(`1. PR ${'가'.repeat(77)}`, false)] }
  const kept = sync([long, two])
  assert.equal(kept.code, 0, kept.result.stderr)
  assert.deepEqual(kept.board.long.details, long.details)
  // 이미 번호가 적혀 있으면 다시 고치지 않는다
  const again = sync([got.board.one])
  assert.equal(again.code, 0, again.result.stderr)
  assert.match(again.result.stdout, /바뀐 항목 없음/)
  assert.deepEqual(again.board.one.details, [step('1. PR #7 머지', false)])
})

test('워크트리 칸이 비워진 뒤에도 담당 worker 의 완료가 보고 단계를 끝낸다', () => {
  repoWith(tmp, [])
  const report = { id: 'measure', status: 'doing', worktree: 'report', details: [step('1. 보고 받기(worker_done)', false)],
    workers: [
      worker('impl', 'old', 'd0', { status: 'done' }),
      worker('follow', 'report', 'd1', { at: '2026-01-02' }),
    ] }
  const lost = sync([report])
  assert.equal(lost.code, 0, lost.result.stderr)
  assert.ok(!lost.board.measure.worktree)
  assert.equal((lost.board.measure.workers as Json[])[1].status, 'lost')

  const waiting = sync([lost.board.measure])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.equal(waiting.board.measure.status, 'doing')
  assert.deepEqual(waiting.board.measure.details, report.details)

  const completed = sync([waiting.board.measure], ['--worker-revivals', '{"d1":"done"}'])
  assert.equal(completed.code, 0, completed.result.stderr)
  assert.equal((completed.board.measure.workers as Json[])[1].status, 'done')
  assert.equal(completed.board.measure.status, 'done')
  assert.deepEqual(completed.board.measure.details, [step('1. 보고 받기(worker_done)', true)])
})

test('이전 worker 가 먼저 복구돼도 마지막 담당자의 완료를 기다린다', () => {
  const report = { id: 'measure', status: 'doing', details: [step('1. 보고 받기(worker_done)', false)],
    workers: [
      worker('impl', 'old', 'd0', { status: 'lost' }),
      worker('follow', 'report', 'd1', { status: 'lost', at: '2026-01-02' }),
    ] }
  const earlier = sync([report], ['--worker-revivals', '{"d0":"done"}'])
  assert.equal(earlier.code, 0, earlier.result.stderr)
  assert.equal(earlier.board.measure.status, 'doing')

  const waiting = sync([earlier.board.measure])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.equal(waiting.board.measure.status, 'doing')
  assert.deepEqual(waiting.board.measure.details, report.details)
  assert.equal((waiting.board.measure.workers as Json[])[0].at, report.workers[0].at)

  const completed = sync([waiting.board.measure], ['--worker-revivals', '{"d1":"done"}'])
  assert.equal(completed.code, 0, completed.result.stderr)
  assert.equal(completed.board.measure.status, 'done')
  assert.deepEqual(completed.board.measure.details, [step('1. 보고 받기(worker_done)', true)])
})

test('대표가 빈 구현 항목의 리뷰가 끝나도 열린 구현 PR 의 항목을 닫지 않는다', () => {
  states = { '7': 'OPEN' }
  const orch = join(tmp, 'orch')
  mkdirSync(join(orch, 'state'), { recursive: true })
  const impl = join(tmp, 'impl.md'), review = join(tmp, 'review.md')
  writeFileSync(impl, '# 구현\n보드 항목 id: implementation')
  writeFileSync(review, '# 리뷰\n보드 항목 id: implementation\n리뷰 PR: #7')
  writeFileSync(join(orch, 'state/launch-history.jsonl'), [
    { at: '2026-01-01T00:00:00Z', dispatch: 'd0', worktree: join(tmp, 'old'), spec: impl },
    { at: '2026-01-02T00:00:00Z', dispatch: 'd1', worktree: join(tmp, 'review'), spec: review },
  ].map((row) => JSON.stringify(row)).join('\n'))
  for (const pr of [7, null]) {
    const r = sync([{ id: 'implementation', status: 'doing', worktree: '', pr, stages: 'pr=1,merge=2',
      details: ['1. PR', '2. 머지'], workers: [worker('review', 'review', 'd1', { pr: 7 })] }],
    ['--worker-ends', '{"d1":"done"}', '--completed-items', '["implementation"]'], { env: { ORCH_DIR: orch } })
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.implementation.status, 'doing')
    assert.equal((r.board.implementation.details as any[])[1].done, false)
  }
})

test('루프 끝남은 해당 줄만 끝내고 done 항목의 줄도 끝낸다', () => {
  const r = sync([
    { id: 'a', status: 'doing', details: ['1. 남음'], workers: [worker('impl', 'w1', 'd1'), worker('review', 'r1', 'd2')] },
    { id: 'b', status: 'done', workers: [worker('review', 'r2', 'd3')] },
  ], ['--worker-ends', '{"d1":"done","d3":"done"}'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal((r.board.a.workers as any[])[0].status, 'done')
  assert.equal((r.board.a.workers as any[])[1].status, 'working')
  assert.equal((r.board.b.workers as any[])[0].status, 'done')
  for (const value of ['[]', 'null', '{"d":"other"}', '{broken']) assert.equal(run(['--board', board, '--repo', tmp, '--worker-ends', value]).code, 2)
})

test('끊김으로 적힌 줄은 되살림 결과대로 working 이나 done 으로 다시 쓰고 항목 상태는 건드리지 않는다', () => {
  const lost = (worktree: string, dispatch: string) => worker('impl', worktree, dispatch, { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00' })
  const r = sync([
    { id: 'a', status: 'doing', details: ['1. 남음'], workers: [lost('w1', 'd1'), lost('w2', 'd2'), lost('w3', 'd3')] },
    { id: 'b', status: 'done', workers: [lost('w4', 'd4'), lost('w5', 'd5')] },
  ], ['--worker-revivals', '{"d1":"working","d2":"done","d4":"working","d5":"done"}'])
  assert.equal(r.code, 0, r.result.stderr)
  const rows = (id: string) => r.board[id].workers as Json[]
  assert.deepEqual(rows('a').map((row) => [row.status, row.endedAt === null]), [['working', true], ['done', false], ['lost', false]])
  assert.equal(rows('a')[2].endedAt, '2026-01-01T00:10:00+09:00')
  assert.equal(r.board.a.status, 'doing')
  // 닫힌 항목은 작업 중으로 되살리지 않지만 성공으로 끝난 줄은 done 으로 고친다
  assert.deepEqual(rows('b').map((row) => row.status), ['lost', 'done'])
  assert.equal(r.board.b.status, 'done')
})

test('끊김 줄의 되살림은 같은 틱에 새로 끊긴 줄과 섞여도 줄마다 따로 적용한다', () => {
  const r = sync([{ id: 'a', status: 'doing', details: ['1. 남음'], workers: [
    worker('impl', 'w1', 'd1', { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00' }),
    worker('follow', 'w2', 'd2'),
  ] }], ['--worker-revivals', '{"d1":"working"}', '--worker-ends', '{"d2":"lost"}'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual((r.board.a.workers as Json[]).map((row) => row.status), ['working', 'lost'])
})

test('끊김 줄을 되살린 리뷰 항목은 이번 틱에 닫지 않는다', () => {
  states = { '7': 'OPEN' }
  const r = sync([{ id: 'review-pr-7-a', status: 'doing', stepAt: '2026-01-01T00:00:00Z', details: ['1. 리뷰'], workers: [
    worker('review', 'r1', 'd1', { pr: 7, status: 'lost', endedAt: '2026-01-02T00:00:00Z' }),
  ] }], ['--worker-revivals', '{"d1":"working"}'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board['review-pr-7-a'].status, 'doing')
  assert.equal((r.board['review-pr-7-a'].workers as Json[])[0].status, 'working')
})

test('워크트리가 없어진 끊김 줄은 working 으로 되살리지 않고 done 으로만 고친다', () => {
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'init')
  const r = sync([{ id: 'a', status: 'doing', details: ['1. 남음'], workers: [
    worker('impl', 'gone', 'd1', { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00' }),
    worker('follow', basename(tmp), 'd2', { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00' }),
    worker('impl', 'gone2', 'd3', { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00' }),
  ] }], ['--worker-revivals', '{"d1":"working","d2":"working","d3":"done"}'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual((r.board.a.workers as Json[]).map((row) => row.status), ['lost', 'working', 'done'])
})

test('되살림이 없는 끊김 줄은 워크트리가 없어졌고 열린 PR 이 없을 때만 done 으로 접는다', () => {
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'init')
  const lost = (worktree: string, dispatch: string, extra = {}) => worker('impl', worktree, dispatch, { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00', ...extra })
  const items = [{ id: 'a', status: 'doing', details: ['1. 남음'], workers: [
    lost('gone-closed', 'd1', { branch: 'feat/closed' }),
    lost('gone-open-branch', 'd2', { branch: 'feat/open' }),
    lost('gone-open-pr', 'd3', { branch: 'feat/renamed', pr: 7 }),
    lost(basename(tmp), 'd4', { branch: 'feat/closed' }),
  ] }]
  // 열린 PR 은 작성자를 가리지 않는 목록(가짜 gh 의 state.list)에서 찾는다. 루프가 주는 내 PR 목록(--open-prs)은 비어 있어도 쓰지 않는다
  states = { list: [{ number: 7, headRefName: 'feat/other', title: 'x' }, { number: 8, headRefName: 'feat/open', title: 'y' }] }
  const r = sync(items, ['--open-prs', '[]'])
  assert.equal(r.code, 0, r.result.stderr)
  // 워크트리가 남은 줄(d4)과 열린 PR 이 있는 줄(d2 브랜치, d3 PR 번호)은 다시 띄울 일이 남았을 수 있어 끊김으로 둔다
  assert.deepEqual((r.board.a.workers as Json[]).map((row) => [row.dispatch, row.status]), [['d1', 'done'], ['d2', 'lost'], ['d3', 'lost'], ['d4', 'lost']])
  assert.equal(r.board.a.status, 'doing')
  // 보고 받기 단계를 기다리는 항목의 줄은 접지 않는다. 접으면 보고를 받은 것으로 단계가 끝나 항목이 닫힌다
  const waiting = sync([{ ...items[0], details: [step('1. 보고 받기(worker_done)', false)] }], ['--open-prs', '[]'])
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.deepEqual((waiting.board.a.workers as Json[]).map((row) => row.status), ['lost', 'lost', 'lost', 'lost'])
  assert.equal(waiting.board.a.status, 'doing')
  // 열린 PR 목록 조회에 실패하면 워크트리 기준으로 접지 않는다
  states = { listFails: true }
  const failed = sync(items)
  assert.equal(failed.code, 0, failed.result.stderr)
  assert.deepEqual((failed.board.a.workers as Json[]).map((row) => row.status), ['lost', 'lost', 'lost', 'lost'])
  // 열린 PR 이 하나도 없으면 워크트리가 없어진 줄은 모두 접힌다
  states = {}
  const fetched = sync(items, ['--open-prs', JSON.stringify([{ number: 8, headRefName: 'feat/open', title: 'y' }])])
  assert.equal(fetched.code, 0, fetched.result.stderr)
  assert.deepEqual((fetched.board.a.workers as Json[]).map((row) => row.status), ['done', 'done', 'done', 'lost'])
})

test('같은 워크트리에 더 늦게 적힌 다른 dispatch 의 줄이 있으면 옛 끊김 줄은 워크트리가 남아도 done 으로 접는다', () => {
  const r = sync([
    { id: 'a', status: 'doing', details: ['1. 남음'], workers: [worker('impl', 'w1', 'd-old', { status: 'lost', at: '2026-11-23T10:00:00+09:00', endedAt: '2026-11-23T11:00:00+09:00' })] },
    { id: 'b', status: 'doing', details: ['1. 남음'], workers: [worker('impl', 'w1', 'd-new', { at: '2026-12-01T10:00:00+09:00' })] },
    // 같은 워크트리를 다른 항목이 재사용해도 리뷰 줄은 접지 않는다. 접으면 리뷰 완료로 세어진다
    { id: 'review-pr-7-r2', status: 'doing', stepAt: '2026-01-01T00:00:00Z', details: ['1. 리뷰'], workers: [worker('review', 'w1', 'd-review', { pr: 7, status: 'lost', at: '2026-11-20T10:00:00+09:00', endedAt: '2026-11-23T11:00:00+09:00' })] },
    // 더 늦은 줄이 없는 끊김 줄은 그대로 둔다
    { id: 'c', status: 'doing', details: ['1. 남음'], workers: [worker('impl', 'w2', 'd-alone', { status: 'lost', at: '2026-11-23T10:00:00+09:00', endedAt: '2026-11-23T11:00:00+09:00' })] },
  ])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal((r.board.a.workers as Json[])[0].status, 'done')
  assert.equal((r.board.b.workers as Json[])[0].status, 'working')
  assert.equal((r.board.c.workers as Json[])[0].status, 'lost')
  assert.equal((r.board['review-pr-7-r2'].workers as Json[])[0].status, 'lost')
})

test('같은 Task 가 다른 워크트리로 넘어가 대체된 끊김 줄은 done 으로 접되, 보고 대기 줄과 리뷰 줄은 끊김으로 둬 항목을 닫지 않는다', () => {
  const lost = (worktree: string, dispatch: string, extra = {}) => worker('impl', worktree, dispatch, { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00', ...extra })
  const r = sync([
    { id: 'plain', status: 'doing', details: ['1. 남음'], workers: [lost('w1', 'd1')] },
    { id: 'report', status: 'doing', details: [step('1. 보고 받기(worker_done)', false)], workers: [lost('w2', 'd2')] },
    { id: 'feature', status: 'doing', details: ['1. 남음'], workers: [lost('w3', 'd3', { 'feature-report': 'pending' })] },
    // 리뷰 줄의 끝남은 리뷰 완료로 세어지므로 대체돼도 접지 않는다. 항목 닫기는 기존 리뷰 규칙(마지막 줄이 끊긴 리뷰 항목)이 정한다
    { id: 'review-pr-7-r2', status: 'doing', stepAt: '2026-01-01T00:00:00Z', details: ['1. 리뷰'], workers: [worker('review', 'w4', 'd4', { pr: 7, status: 'lost', endedAt: '2026-01-02T00:00:00Z' })] },
  ], ['--worker-revivals', '{"d1":"superseded","d2":"superseded","d3":"superseded","d4":"superseded"}'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal((r.board.plain.workers as Json[])[0].status, 'done')
  assert.equal((r.board.report.workers as Json[])[0].status, 'lost')
  assert.equal(r.board.report.status, 'doing')
  assert.deepEqual(r.board.report.details, [step('1. 보고 받기(worker_done)', false)])
  assert.equal((r.board.feature.workers as Json[])[0].status, 'lost')
  assert.equal((r.board['review-pr-7-r2'].workers as Json[])[0].status, 'lost')
})

test('기능 단계 보고를 기다리는 줄과 dispatch 없는 끊김 줄은 워크트리가 없어지고 열린 PR 이 없어도 접지 않고, 접은 줄은 배정 시각을 지킨다', () => {
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'init')
  const r = sync([{ id: 'a', status: 'doing', details: ['1. 남음'], workers: [
    worker('impl', 'gone-feature', 'd1', { status: 'lost', 'feature-report': 'pending', endedAt: '2026-01-01T00:10:00+09:00' }),
    worker('impl', 'gone-plain', 'd2', { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00' }),
    // dispatch 가 없는 줄은 접으면 배정 시각이 지금으로 덮여 최신 담당 줄로 보이므로 그대로 둔다
    { ...worker('impl', 'gone-nodispatch', '', { status: 'lost', at: '2025-12-01T00:00:00+09:00', endedAt: '2026-01-01T00:10:00+09:00' }), dispatch: null },
  ] }], ['--open-prs', '[]'])
  assert.equal(r.code, 0, r.result.stderr)
  const rows = r.board.a.workers as Json[]
  assert.deepEqual(rows.map((row) => row.status), ['lost', 'done', 'lost'])
  assert.equal(rows[2].at, '2025-12-01T00:00:00+09:00')
  // 접은 줄은 배정 시각을 그대로 지킨다
  assert.equal(rows[1].at, '2026-01-01')
})

// 보드를 나눠 쓰는 두 저장소의 루프가 같은 틱에 차례로 돈다. 한쪽은 되살리고 다른 쪽은 자기 git 목록에 없는 워크트리를 보게 된다(2026-11-17 fos-assistant, fos-agents).
// 저장소 둘은 각자 git 목록과 띄우기 이력을 갖는다. 이력은 ORCH_DIR 로 저장소마다 나눈다
function repoWith(dir: string, own: string[], worktrees: string[] = []): { repo: string; env: Record<string, string> } {
  mkdirSync(dir, { recursive: true })
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'init')
  for (const name of worktrees) git('worktree', 'add', '-q', '-b', name, join(dir, 'wt', name))
  const orch = join(dir, 'orch')
  mkdirSync(join(orch, 'state'), { recursive: true })
  writeFileSync(join(orch, 'state/launch-history.jsonl'), own.map((dispatch) => JSON.stringify({ at: '2026-01-01T00:00:00Z', dispatch, worktree: join(dir, 'wt', 'x'), spec: join(dir, 'x.md') })).join('\n'))
  return { repo: dir, env: { ORCH_DIR: orch } }
}

test('다른 저장소가 띄운 살아 있는 worker 의 줄은 이 저장소의 루프가 끊김으로 쓰지 않아 되살린 줄이 다음 틱에도 working 이다', () => {
  const owner = repoWith(join(tmp, 'owner'), ['d-theirs'], ['theirs'])
  const sharer = repoWith(join(tmp, 'sharer'), ['d-mine'])
  const tick = (who: { repo: string; env: Record<string, string> }, extra: string[] = []) =>
    run(['--board', board, '--repo', who.repo, ...extra], { env: who.env })
  writeFileSync(join(tmp, 'state.json'), JSON.stringify(states))
  writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', worktree: 'theirs', details: ['1. 남음'], workers: [
    worker('follow', 'theirs', 'd-theirs', { status: 'lost', endedAt: '2026-01-01T00:10:00+09:00' }),
  ] }] }))
  const state = () => {
    const item = load().a
    return { worktree: item.worktree, rows: (item.workers as Json[]).map((row) => [row.status, row.endedAt]) }
  }
  // 틱 1: 띄운 저장소의 루프가 되살리고, 보드만 나눠 쓰는 저장소의 루프가 이어서 같은 보드를 본다
  assert.equal(tick(owner, ['--worker-revivals', '{"d-theirs":"working"}']).code, 0)
  assert.deepEqual(state(), { worktree: 'theirs', rows: [['working', null]] })
  assert.equal(tick(sharer).code, 0)
  assert.deepEqual(state(), { worktree: 'theirs', rows: [['working', null]] })
  // 틱 2: 이미 working 인 줄은 두 루프 모두 그대로 둔다
  assert.equal(tick(owner, ['--worker-ends', '{}']).code, 0)
  assert.equal(tick(sharer).code, 0)
  assert.deepEqual(state(), { worktree: 'theirs', rows: [['working', null]] })
})

test('이 저장소가 띄운 worker 의 워크트리가 사라졌으면 띄우기 이력이 있어도 끊김으로 쓴다', () => {
  const mine = repoWith(join(tmp, 'mine'), ['d-mine'])
  writeFileSync(join(tmp, 'state.json'), JSON.stringify(states))
  writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', worktree: 'gone', details: ['1. 남음'], workers: [
    worker('impl', 'gone', 'd-mine'), worker('follow', 'theirs', 'd-theirs'),
  ] }] }))
  const r = run(['--board', board, '--repo', mine.repo], { env: mine.env })
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual((load().a.workers as Json[]).map((row) => row.status), ['lost', 'working'])
})

test('여러 저장소가 같은 브랜치 이름으로 연 PR 은 그 저장소가 띄운 줄에만 잇고, 다른 저장소 줄의 PR 번호는 지우거나 조회하지 않는다', () => {
  // 2026-11-23 OCR: 세 저장소의 worker 가 같은 브랜치로 PR 을 열었고 한 저장소의 PR 이 다른 저장소 줄에 붙었다
  const admin = repoWith(join(tmp, 'admin'), ['d-admin'])
  const metering = repoWith(join(tmp, 'metering'), ['d-metering'])
  // 두 저장소 모두 워크트리의 실제 브랜치가 tc/548 이다
  for (const [who, name] of [[admin, 'wt-admin'], [metering, 'wt-metering']] as const) {
    const r = spawnSync('git', ['-C', who.repo, 'worktree', 'add', '-q', '-b', 'tc/548', join(who.repo, 'wt', name)], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  const branch = { branch: 'tc/548' }
  writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', details: ['1. 구현', '2. 머지'], workers: [
    worker('impl', 'wt-admin', 'd-admin', { ...branch, at: '2026-01-01T00:00:00Z' }),
    worker('impl', 'wt-metering', 'd-metering', { ...branch, at: '2026-01-01T00:05:00Z' }),
  ] }] }))
  const tick = (who: { repo: string; env: Record<string, string> }, open: unknown[], state: Record<string, unknown>) => {
    // 가짜 gh 는 --repo 폴더의 state.json 을 읽는다. 저장소마다 PR 번호가 따로다
    writeFileSync(join(who.repo, 'state.json'), JSON.stringify(state))
    const r = run(['--board', board, '--repo', who.repo, '--open-prs', JSON.stringify(open)], { env: who.env })
    assert.equal(r.code, 0, r.stderr)
  }
  const rows = () => Object.fromEntries((load().a.workers as Json[]).map((row) => [row.worktree, row.pr]))
  // Admin 의 루프: 가장 최근 줄은 Metering 의 것이지만 Admin 줄에 잇는다
  tick(admin, [{ number: 48, headRefName: 'tc/548' }], { '48': 'OPEN' })
  assert.deepEqual(rows(), { 'wt-admin': 48, 'wt-metering': null })
  // Metering 의 루프: Admin 의 #48 이 pr 칸에 있어도 자기 줄에 자기 PR 을 잇는다. Metering 저장소의 #48 은 없는 PR 이라 조회하면 실패한다
  tick(metering, [{ number: 12, headRefName: 'tc/548' }], { '12': 'OPEN' })
  assert.deepEqual(rows(), { 'wt-admin': 48, 'wt-metering': 12 })
  assert.deepEqual([...String(load().a.pr).matchAll(/\d+/g)].map((m) => m[0]).sort(), ['12', '48'])
  // Metering 의 PR 이 머지돼 그 단계를 끝내고 pr 칸을 비워도 Admin 의 #48 은 남는다
  writeFileSync(board, JSON.stringify({ items: [{ ...load().a, details: ['1. 구현 #12', '2. 머지'] }] }))
  tick(metering, [], { '12': 'MERGED' })
  assert.equal(load().a.status, 'doing')
  assert.equal(String(load().a.pr), '48')
})

test('다른 저장소 줄의 PR 이 pr 칸에 남아 있으면 이 저장소 PR 이 머지돼도 항목을 닫지 않고 그 PR 번호를 남긴다', () => {
  const mine = repoWith(join(tmp, 'mine'), ['d-mine'])
  const done = { status: 'done', endedAt: '2026-01-01T01:00:00Z' }
  const item = (extra = {}) => ({ id: 'a', status: 'doing', pr: '7, 9', details: [step('1. PR', false), step('2. 머지', false)], workers: [
    worker('impl', 'mine', 'd-mine', { pr: 7, ...done }), worker('impl', 'theirs', 'd-theirs', { pr: 9, ...done }),
  ], ...extra })
  const tick = (items: Json[], extra: Json = {}) => {
    // 이 저장소의 #9 는 없는 PR 이라 조회하면 실패한다
    writeFileSync(join(mine.repo, 'state.json'), JSON.stringify({ '7': 'MERGED', ...extra }))
    writeFileSync(board, JSON.stringify({ items }))
    const r = run(['--board', board, '--repo', mine.repo, '--open-prs', '[]'], { env: mine.env })
    assert.equal(r.code, 0, r.stderr)
    return load().a
  }
  for (const stages of [{ stages: 'pr=1,merge=2' }, {}]) {
    const got = tick([item(stages)])
    assert.equal(got.status, 'doing', JSON.stringify(stages))
    assert.equal(String(got.pr), '9', JSON.stringify(stages))
    assert.ok(prNumbersOf(got['merged-pr']).includes('7'), JSON.stringify(stages))
  }
  // 그 저장소가 #9 의 머지를 반영해 pr 칸에서 빠졌으면 막지 않는다
  assert.equal(tick([item({ pr: '', 'merged-pr': '7, 9', details: [step('1. PR', true), step('2. 머지', true)] })]).status, 'done')
})

const prNumbersOf = (field: unknown): string[] => [...String(field ?? '').matchAll(/\d+/g)].map((m) => m[0])

test('다른 저장소의 구현 줄만 있는 항목은 대표 브랜치로도 이 저장소 PR 을 잇지 않는다', () => {
  const mine = repoWith(join(tmp, 'mine'), ['d-mine'])
  writeFileSync(join(mine.repo, 'state.json'), JSON.stringify({ '9': 'OPEN' }))
  writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', branch: 'tc/548', details: ['1. 구현'], workers: [worker('impl', 'theirs', 'd-theirs', { branch: 'tc/548' })] }] }))
  const r = run(['--board', board, '--repo', mine.repo, '--open-prs', JSON.stringify([{ number: 9, headRefName: 'tc/548' }])], { env: mine.env })
  assert.equal(r.code, 0, r.stderr)
  assert.equal(load().a.pr, undefined)
})

test('--worker-revivals 는 dispatch 와 working|done|superseded 객체만 받는다', () => {
  writeFileSync(board, JSON.stringify({ items: [] }))
  for (const value of ['[]', 'null', '{"d":"lost"}', '{broken']) assert.equal(run(['--board', board, '--repo', tmp, '--worker-revivals', value]).code, 2)
})

test('사라진 대표 줄을 끝낸 뒤 남은 후속 줄로 대표를 바꾼다', () => {
  // 실제 git 워크트리 목록을 사용한다.
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-qm', 'init')
  const name = basename(tmp)
  for (const follow of [true, false]) {
    const r = sync([{ id: 'a', status: 'doing', worktree: 'missing', details: ['1. 남음'], workers: [
      worker('impl', 'missing', 'd1'), ...(follow ? [worker('follow', name, 'd2', { at: '2026-02-01' })] : []),
    ] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal((r.board.a.workers as any[])[0].status, 'lost')
    assert.equal(r.board.a.worktree, follow ? name : undefined)
  }
})

test('리뷰 줄의 보고는 리뷰만 하는 항목만 닫고 구현 항목을 닫지 않는다', () => {
  states = { '7': 'OPEN' }
  const r = sync([
    { id: 'review-pr-7-a', status: 'doing', details: ['1. 리뷰'], workers: [worker('review', 'r', 'd1', { pr: 7 })] },
    { id: 'impl-a', status: 'doing', details: ['1. 구현'], workers: [worker('impl', 'w', 'd0'), worker('review', 'r2', 'd2', { pr: 7 })] },
  ], ['--worker-ends', '{"d1":"done","d2":"done"}'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board['review-pr-7-a'].status, 'done')
  assert.equal(r.board['impl-a'].status, 'doing')
})

test('마지막 PR 을 판정하지 못하면 작업 중 리뷰 worker 가 있어도 항목을 닫지 않는다', () => {
  states = { '7': 'MERGED' }
  const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지'], workers: [
    worker('impl', 'w', 'd0'), worker('review', 'r', 'd1', { pr: 7 }),
  ] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.a.status, 'doing')
  assert.deepEqual(r.board.a.details, ['1. PR', '2. 머지'])
  assert.equal((r.board.a.workers as any[])[1].status, 'working')
})

test('리뷰만 있는 항목은 마지막 줄이 끊겨도 닫고 상태 변경 뒤 끝난 줄만 복구한다', () => {
  states = { '7': 'OPEN' }
  for (const first of ['done', 'lost']) {
    const r = sync([{ id: 'review-pr-7-a', status: 'doing', details: ['1. 리뷰'], workers: [
      worker('review', 'r1', 'd1', { pr: 7, status: first }),
      worker('review', 'r2', 'd2', { pr: 7 }),
    ] }], ['--worker-ends', '{"d2":"lost"}'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board['review-pr-7-a'].status, 'done')
    assert.equal((r.board['review-pr-7-a'].workers as any[])[1].status, 'lost')
  }
  const r = sync([{ id: 'review-pr-7-a', status: 'doing', stepAt: '2026-01-01T00:00:00Z', details: ['1. 리뷰'], workers: [
    worker('review', 'r1', 'd1', { pr: 7, status: 'lost', endedAt: '2026-01-02T00:00:00Z' }),
  ] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board['review-pr-7-a'].status, 'done')
})

test('다시 연 리뷰 항목은 지난 끝남과 지난 완료 보고로 닫지 않는다', () => {
  states = { '7': 'OPEN' }
  const r = sync([{ id: 'review-pr-7', status: 'doing', stepAt: '2026-01-03T00:00:00Z', details: [{ text: '1. 후속 확인', done: false }], workers: [
    worker('review', 'r1', 'd1', { pr: 7, status: 'done', endedAt: '2026-01-02T00:00:00Z' }),
  ] }], ['--worker-ends', '{"d1":"done"}', '--completed-items', '["review-pr-7"]', '--completed-reviews', '[7]'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board['review-pr-7'].status, 'doing')
  assert.equal((r.board['review-pr-7'].details as any[])[0].done, false)
})

test('시각 wait 는 첫 단계가 아니어도 지난 줄만 끝내고, 표시 없는 단계가 열린 wait 항목만 doing 으로 되돌린다', () => {
  const details = ['참고: 설명', '1. 아직 앞 단계', '2. [wait: 2020-01-01 00:00] 지난 시각',
    '3. [wait: 2099-01-01 00:00] 미래', '4. [wait: 2026-02-30 00:00] 잘못된 날짜', '5. [wait: 내일 아침] 글', '6. [wait] 조건']
  const result = sync(['doing', 'wait', 'todo', 'done'].map(status => ({ id: status, status, details })))
  assert.equal(result.code, 0, result.result.stderr)
  for (const status of ['doing', 'wait', 'todo', 'done']) {
    const item = result.board[status]
    // 표시 없는 앞 단계가 열려 있으면 wait 만 doing 이 된다. doing 은 그대로다
    assert.equal(item.status, status === 'wait' ? 'doing' : status)
    const rows = item.details as Array<Json | string>
    const marked = rows.filter(row => typeof row === 'object' && row.done === true).map(row => (row as Json).text)
    assert.deepEqual(marked, status === 'done' ? [] : [details[2]])
  }
})

describe('board-sync', () => {
  test('리뷰 완료 보고는 PR 이 열려 있어도 리뷰 항목의 남은 단계를 끝낸다', () => {
    states['7'] = 'OPEN'
    const result = sync([{ id: 'review-pr-7', status: 'doing', details: ['1. 리뷰', '2. 결과 보고'], worktree: 'review' }], ['--completed-reviews', '[7]'])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board['review-pr-7'].status, 'done')
    assert.ok((result.board['review-pr-7'].details as Json[]).every((detail) => detail.done))
  })

  test('대상 PR 이 머지되면 PR 칸이 빈 리뷰 항목도 끝내고 열린 리뷰는 남긴다', () => {
    states['7'] = 'MERGED'
    states['8'] = 'OPEN'
    const result = sync([
      { id: 'review-pr-7', status: 'doing', details: ['1. 리뷰', '2. 결과 보고'] },
      { id: 'review-pr-8', status: 'doing', details: ['1. 리뷰'] },
    ])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board['review-pr-7'].status, 'done')
    assert.equal(result.board['review-pr-8'].status, 'doing')
  })

  test('재리뷰, 다시 띄운 리뷰, 인수 검증 항목도 worker_done 이나 대상 PR 머지 뒤 끝낸다', () => {
    states['477'] = 'OPEN'
    states['486'] = 'MERGED'
    states['9'] = 'OPEN'
    const result = sync([
      { id: 'review-pr-477-r2', status: 'doing', details: ['1. 리뷰'] },
      { id: 'review-pr-486-b', status: 'doing', details: ['1. 리뷰'] },
      { id: 'verify-pr-486', status: 'doing', details: ['1. 검증'] },
      { id: 'review-pr-9-r2', status: 'doing', details: ['1. 리뷰'] },
    ], ['--completed-items', '["review-pr-477-r2"]', '--completed-reviews', '[9]'])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board['review-pr-477-r2'].status, 'done')
    assert.equal(result.board['review-pr-486-b'].status, 'done')
    assert.equal(result.board['verify-pr-486'].status, 'done')
    assert.equal(result.board['review-pr-9-r2'].status, 'doing')
  })

  test('review-pr-12abc 같은 다른 꼴의 id 는 리뷰 항목으로 보지 않는다', () => {
    states['12'] = 'MERGED'
    const result = sync([{ id: 'review-pr-12abc', status: 'doing', details: ['1. 리뷰'] }], ['--completed-reviews', '[12]'])
    assert.equal(result.code, 0, result.result.stderr)
    assert.equal(result.board['review-pr-12abc'].status, 'doing')
  })

  test('BOARD_BIN 이 없으면 저장소의 extensions/work-board/bin/board.ts 가 보드 항목을 done 으로 바꾼다', () => {
    states['7'] = 'MERGED'
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현 #7'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
  })

  test('짧은 출력은 BOARD <id> 와 BOARD-SYNC 판정 줄이고 설명 줄이 없다', () => {
    states['7'] = 'MERGED'
    writeFileSync(join(tmp, 'state.json'), JSON.stringify(states))
    writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현 #7'] }] }))
    // 짧은 출력 신호를 모듈 로드 때 읽는 실제 진입점으로 본다
    const r = run(['--board', board, '--repo', tmp], { env: { ORCH_OUTPUT: 'short' }, spawn: true })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.stdout.trim().split('\n'), ['BOARD a done', 'BOARD-SYNC 1'])
    assert.equal(load().a.status, 'done')
  })

  test('PR 번호가 없는 남은 단계는 머지로 끝내지 않는다', () => {
    states['7'] = 'MERGED'
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['✓ 1. 구현', '2. PR 리뷰 반영', '✓ 3. 머지'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.a.pr, undefined)
    assert.deepEqual(r.board.a.details, [step('1. 구현', true), step('2. PR 리뷰 반영', false), step('3. 머지', true)])
    assert.match(r.result.stdout, /BOARD-UNMATCHED a PR #7/)
  })

  test('끝나지 않은 단계가 둘이면 그 PR 번호의 단계만 끝내고 pr 칸을 비운다', () => {
    states['7'] = 'MERGED'
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['1. PR #7 머지', '2. dev 테스트', '3. 후속 PR #70'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal('pr' in r.board.a, false)
    assert.deepEqual(r.board.a.details, [step('1. PR #7 머지', true), step('2. dev 테스트', false), step('3. 후속 PR #70', false)])
  })

  test('끝나지 않은 단계가 하나면 항목을 끝낸다', () => {
    states['7'] = 'MERGED'
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['✓ 1. 구현', '2. 머지 #7'] }])
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(r.board.a.details, [step('1. 구현', true), step('2. 머지 #7', true)])
  })

  test('체크박스 단계는 보드 명령이 done 값으로 끝내고 본문에 표시를 저장하지 않는다', () => {
    states['7'] = 'MERGED'
    const r = sync([
      { id: 'a', status: 'doing', pr: '#7', details: ['[x] 1. 구현', '[ ] 2. 머지 #7', '[ ] 3. 배포'] },
      { id: 'b', status: 'doing', pr: '#7', next: '[x] 1. 구현\n[ ] 2. 머지 #7' },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, [step('1. 구현', true), step('2. 머지 #7', true), step('3. 배포', false)])
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual(r.board.b.next, [step('1. 구현', true), step('2. 머지 #7', true)])
    assert.equal(r.board.b.status, 'done')
  })

  test('참고 줄은 끝나지 않은 단계로 세지 않는다', () => {
    states['7'] = 'MERGED'
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['✓ 1. 구현', '2. 머지 #7', '참고: 후속 검토'] }])
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(r.board.a.details, [step('1. 구현', true), step('2. 머지 #7', true), step('참고: 후속 검토', false)])
  })

  test('열린 PR 은 단계를 건드리지 않고 상태 줄도 쓰지 않는다', () => {
    states['8'] = 'OPEN'
    const items = [{ id: 'a', status: 'doing', pr: '8', details: ['1. 구현', '2. 리뷰'] }]
    const before = JSON.stringify({ items })
    const r = sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, 'utf8'), before)
  })

  test('옛 자동 줄은 지운다', () => {
    states['8'] = 'OPEN'
    const r = sync([{ id: 'a', status: 'doing', pr: '8', details: ['1. 구현', '자동: PR #8 OPEN CLEAN'] }])
    assert.deepEqual(r.board.a.details, [step('1. 구현', false)])
    assert.equal(r.board.a.status, 'doing')
  })

  test('객체 단계는 옛 줄을 지우고 다시 돌려도 같다', () => {
    states['7'] = 'MERGED'
    const r = sync([
      { id: 'a', status: 'doing', pr: '7', details: [step('1. 구현', true), step('2. 머지 #7', false), step('3. 배포', false), step('자동: PR #7 OPEN', false)] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, [step('1. 구현', true), step('2. 머지 #7', true), step('3. 배포', false)])
    const again = sync(Object.values(r.board))
    assert.equal(again.code, 0, again.result.stderr)
    assert.deepEqual(again.board, r.board)
  })

  test('done 항목, 조회에 실패한 PR 은 건너뛴다', () => {
    states['7'] = 'MERGED'
    const items = [{ id: 'd', status: 'done', pr: '7' }, { id: 'x', status: 'doing', pr: '99', details: ['1. 구현'] }]
    const before = JSON.stringify({ items })
    const r = sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, 'utf8'), before)
    assert.match(r.result.stdout, /board-sync: 바뀐 항목 없음/)
  })

  test('--dry-run 은 보드를 고치지 않고 바뀔 항목과 부를 명령을 낸다', () => {
    states['7'] = 'MERGED'
    const items = [{ id: 'a', status: 'doing', pr: '7', details: ['1. 구현 #7'] }]
    const before = JSON.stringify({ items })
    const r = sync(items, ['--dry-run'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, 'utf8'), before)
    assert.equal(r.result.stdout, 'a -> done\n  step a 1 --auto merge:7\n  set a done --worktree  --auto merge:7\nboard-sync: a\n')
  })

  test('단계 목록을 모르는 보드 명령이면 고치지 않고 1 로 멈춘다', () => {
    const oldBin = join(tmp, 'old-board.py')
    writeFileSync(oldBin, 'import sys\nsys.exit(2)\n')
    states['7'] = 'MERGED'
    const r = sync([{ id: 'a', status: 'doing', pr: '7', details: ['1. 구현'] }], [], { boardBin: oldBin })
    assert.equal(r.code, 1)
    assert.equal(r.board.a.status, 'doing')
    assert.match(r.result.stderr, /단계 목록을 읽지 못했다: a/)
  })

  test('보드를 읽지 못하면 1 이다', () => {
    // 잡지 않은 예외로 끝나는 실제 진입점의 종료 코드를 본다
    assert.equal(run(['--board', join(tmp, 'none.json')], { spawn: true }).code, 1)
  })

})


test('같은 브랜치의 열린 PR 만 연결하고 다음 틱에도 보존한다', () => {
  states['9'] = 'OPEN'
  const r = sync([{ id: 'a', status: 'doing', branch: 'feat/a', details: ['1. 구현'] }], ['--open-prs', JSON.stringify([{ number: 8, headRefName: 'feat/ab' }, { number: 9, headRefName: 'feat/a' }])])
  assert.equal(r.code, 0, r.result.stderr)
  // board.ts 가 PR 번호 하나를 숫자로 저장한다
  assert.equal(r.board.a.pr, 9)
  assert.equal(r.board.a.status, 'doing')
  assert.equal(run(['--board', board, '--repo', tmp]).code, 0)
  assert.equal(load().a.pr, 9)
})

test('pr 칸이 비어도 같은 브랜치의 머지 PR 로 남은 단계를 끝낸다', () => {
  const merged = [{ number: 9, headRefName: 'feat/a', state: 'MERGED' }]
  const r = sync([{ id: 'a', status: 'doing', branch: 'feat/a', details: ['✓ 1. 구현', '2. 머지 #9'] }], ['--open-prs', '[]'])
  writeFileSync(join(tmp, 'state.json'), JSON.stringify({ list: merged }))
  const result = run(['--board', board, '--repo', tmp, '--open-prs', '[]'])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(load().a.status, 'done')
  assert.deepEqual(load().a.details, [step('1. 구현', true), step('2. 머지 #9', true)])
})

test('후속 단계가 여럿 남아 비운 PR 은 다음 틱에 다시 연결하지 않는다', () => {
  sync([{ id: 'a', status: 'doing', branch: 'feat/a', details: ['1. PR #9', '2. 검증'] }])
  writeFileSync(join(tmp, 'state.json'), JSON.stringify({ list: [{ number: 9, headRefName: 'feat/a', state: 'MERGED' }, { number: 8, headRefName: 'feat/a', state: 'MERGED' }] }))
  for (let n = 0; n < 3; n++) {
    const r = run(['--board', board, '--repo', tmp, '--open-prs', '[]'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(load().a.status, 'doing')
    assert.equal(load().a.pr, undefined)
    assert.deepEqual(load().a.details, [step('1. PR #9', true), step('2. 검증', false)])
  }
})


test('저장한 branch 가 없어도 실제 worktree 브랜치로 PR 을 연결한다', () => {
  const init = spawnSync('git', ['init', '-b', 'feat/a', tmp], { encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  states['9'] = 'OPEN'
  const r = sync([{ id: 'a', status: 'doing', worktree: basename(tmp), details: ['1. 구현'] }], ['--open-prs', JSON.stringify([{ number: 9, headRefName: 'feat/a' }])])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.a.pr, 9)
  assert.equal(r.board.a.branch, 'feat/a')
})

describe('board-sync 마지막 PR 판정', () => {
  // finish 절의 판정 규칙을 둔다. 지시서 폴더는 tmp/specs 다
  function rules(): void {
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    mkdirSync(join(tmp, 'specs'), { recursive: true })
    writeFileSync(
      join(tmp, '.orch', 'config.json'),
      JSON.stringify({ finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]', spec_task_pattern: '^업무: (PROJ-[0-9]+)', specs_dir: 'specs' } }),
    )
  }

  test('마지막 PR 이어도 수동 단계는 보존한다', () => {
    rules()
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 마무리', headRefName: 'feat/b' }
    states.open = [{ number: 8, title: '[PROJ-2] 다른 업무' }]
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['1. PR #7', '2. dev 확인', '3. 문서'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual(r.board.a.details, [step('1. PR #7', true), step('2. dev 확인', false), step('3. 문서', false)])
    assert.match(r.result.stdout, /a 마지막 PR 판정: 마지막\(업무 PROJ-1, 남은 PR 없음, 남은 지시서 없음\)/)
  })

  test('같은 업무의 열린 PR 이나 지시서가 남으면 그 PR 단계만 끝내고 남은 일을 적는다', () => {
    rules()
    writeFileSync(join(tmp, 'specs', 'spec-c.md'), '# c\n업무: PROJ-1\n브랜치: `feat/c`\n')
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 앞부분', headRefName: 'feat/b' }
    states.open = [{ number: 9, title: '[PROJ-1] 뒷부분' }]
    const r = sync([{ id: 'a', status: 'doing', pr: '7', details: ['1. PR #7', '2. 마무리', '남은 일: 옛 줄'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.a.pr, undefined)
    assert.equal(r.board.a['merged-pr'], 7)
    assert.deepEqual(r.board.a.details, [step('1. PR #7', true), step('2. 마무리', false), step('남은 일: PR #9, 지시서 spec-c.md', false)])
  })

  test('남은 단계가 하나여도 중간 PR 이면 done 으로 바꾸지 않는다', () => {
    rules()
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 앞부분', headRefName: 'feat/b' }
    states.open = [{ number: 9, title: '[PROJ-1] 뒷부분' }]
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual(r.board.a.details, [step('1. 구현', false), step('남은 일: PR #9', false)])
  })

  test('그 PR 의 마무리가 돌고 있으면 항목을 고치지 않고 마무리에 맡긴다', () => {
    rules()
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 마무리', headRefName: 'feat/b' }
    mkdirSync(join(tmp, '.orch', 'queue'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'queue', 'finish-7.pid'), String(process.pid))
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.a.pr, '#7')
    assert.match(r.result.stdout, /a 는 PR 7 의 마무리\(finish-pr\)가 돌고 있어 그쪽에 맡긴다/)
  })

  test('연동 요청에 연결된 항목만 최종 닫기를 PR 마무리에 맡긴다', () => {
    rules()
    states['7'] = states['8'] = states['9'] = 'MERGED'
    for (const pr of [7, 8, 9]) states[`info:${pr}`] = { title: `[PROJ-${pr}] 마무리`, headRefName: `feat/pr-${pr}` }
    const dir = join(tmp, '.orch/state/requests')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'R1.json'), JSON.stringify({ id: 'R1', number: 1, repo: tmp, title: '연동 요청', state: 'accepted', from: { repo: tmp, run: 'r' },
      delivery_id: 'approval', board: { to: 'integrated' }, scope_version: 2 }))
    writeFileSync(join(dir, 'R2.json'), JSON.stringify({ id: 'R2', number: 2, repo: tmp, title: '기존 요청', state: 'accepted', from: { repo: tmp, run: 'r' },
      board: { to: 'legacy' } }))
    const r = sync(['integrated', 'legacy', 'ordinary'].map((id, index) => ({ id, status: 'doing', pr: String(index + 7), details: [`1. PR #${index + 7}`] })))
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.integrated.status, 'doing')
    assert.equal(r.board.integrated.pr, '7')
    assert.equal(r.board.legacy.status, 'done')
    assert.equal(r.board.ordinary.status, 'done')
  })

  test('gh 조회가 실패해 판정하지 못하면 고치지 않고 다음 틱에 다시 판정한다', () => {
    rules()
    states['7'] = 'MERGED'
    // 제목과 브랜치 조회(info:7)가 없어 실패한다
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.a.pr, '#7')
    assert.match(r.result.stdout, /다음 틱에 다시 판정\(PR 7 의 제목과 브랜치를 읽지 못했다\)/)
  })

  test('마지막 PR 로 done 이 되면 남은 일 줄을 지운다', () => {
    rules()
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 마무리', headRefName: 'feat/b' }
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['✓ 1. 구현', '남은 일: PR #6', '2. 머지 #7'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(r.board.a.details, [step('1. 구현', true), step('2. 머지 #7', true)])
  })

  test('판정하지 못해도 PR 번호 없는 한 단계는 남긴다', () => {
    rules()
    states['7'] = 'MERGED'
    states['info:7'] = { title: '업무 번호 없는 제목', headRefName: 'feat/b' }
    const r = sync([{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.match(r.result.stdout, /BOARD-UNMATCHED a PR #7/)
    assert.match(r.result.stdout, /PR 번호의 단계만 끝냄\(판정하지 못했다: PR 제목, 브랜치 이름, 보드 업무 번호에서 업무 번호를 찾지 못했다/)
  })

  test('done 이 아닌 항목이면 wait 이어도 같은 브랜치의 열린 PR 을 연결한다', () => {
    states['9'] = 'OPEN'
    const r = sync([{ id: 'a', status: 'wait', branch: 'feat/a' }], ['--open-prs', JSON.stringify([{ number: 9, headRefName: 'feat/a' }])])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, 9)
  })
})

describe('board-sync 마일스톤 항목', () => {
  const four = [step('1. PR', false), step('2. 머지', false), step('3. 배포', false), step('4. 릴리스', false)]
  const config = (body: unknown) => {
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify(body))
  }
  // tmp 를 커밋 하나가 있는 git 저장소로 만들고 그 커밋을 낸다
  const gitRepo = (): string => {
    const git = (...args: string[]) => {
      const done = spawnSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
      return done.stdout.trim()
    }
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'merge')
    return git('rev-parse', 'HEAD')
  }

  test('PR 이 열려 있으면 [pr] 단계만 끝낸다', () => {
    states['7'] = 'OPEN'
    const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', false)])
  })

  test('pr 칸이 비면 branch 로 머지된 PR 을 찾고, 판정 규칙이 없으면 마지막 PR 로 보고 기본 done 지점(merge)에서 done 으로 바꾼다', () => {
    states.list = [{ number: 7, headRefName: 'feat/a', state: 'MERGED' }]
    const r = sync([{ id: 'a', status: 'doing', branch: 'feat/a', stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)] }], [
      '--open-prs',
      '[]',
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', true)])
    assert.equal(r.board.a.pr, 7)
    assert.equal(r.board.a['merged-pr'], 7)
  })

  test('done 지점이 release 면 머지 뒤에도 doing 으로 두고 pr 칸을 남기며 다시 판정하지 않는다', () => {
    config({ board: { done_after: 'release' }, finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]' } })
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 작업', headRefName: 'feat/a' }
    const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2,deploy=3,release=4', details: four }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.a.pr, 7)
    assert.equal(r.board.a['merged-pr'], 7)
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', true), step('3. 배포', false), step('4. 릴리스', false)])
    const again = run(['--board', board, '--repo', tmp])
    assert.equal(again.code, 0, again.stderr)
    assert.match(again.stdout, /바뀐 항목 없음/)
  })

  test('마지막 PR 을 판정하지 못해도 모든 단계와 작업이 끝났으면 done 으로 바꾼다', () => {
    states['7'] = 'MERGED'
    const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', true)])
    assert.match(r.result.stdout, /마지막 PR 을 판정하지 못했지만 모든 단계가 끝났고 열린 PR, 작업 중 worker, 남은 일 줄이 없어 done 으로 바꾼다/)
  })

  test('마지막 PR 판정 규칙을 읽지 못하면 모든 단계가 끝나도 done 으로 바꾸지 않는다', () => {
    config({ finish: { task_pattern: '[' } })
    states['7'] = 'MERGED'
    const details = [step('1. PR', false), step('2. 머지', false)]
    const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2', details }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual(r.board.a.details, details)
    assert.match(r.result.stderr, /마지막 PR 판정 규칙을 읽지 못해 PR 번호의 단계만 끝낸다/)
    assert.match(r.result.stdout, /마지막 PR 판정 규칙을 읽지 못해 done 으로 바꾸지 않는다/)
  })

  test('마지막 PR 을 판정하지 못했을 때 작업 중 worker, 열린 PR, 남은 단계가 있으면 그대로 둔다', () => {
    states['7'] = 'MERGED'
    states['8'] = 'OPEN'
    const cases = [
      { id: 'worker', pr: 7, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)], workers: [worker('review', 'r', 'd1')] },
      { id: 'open', pr: '7, 8', stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)] },
      { id: 'step', pr: 7, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false), step('3. 추가 확인', false)] },
    ].map((item) => ({ status: 'doing', ...item }))
    const r = sync(cases)
    assert.equal(r.code, 0, r.result.stderr)
    for (const id of ['worker', 'step']) {
      assert.equal(r.board[id].status, 'doing')
      assert.deepEqual(r.board[id].details, cases.find((item) => item.id === id)?.details)
    }
    assert.equal(r.board.open.status, 'doing')
    assert.deepEqual(r.board.open.details, [step('1. PR', true), step('2. 머지', true)])
    assert.equal(String(r.board.open.pr), '8')
    assert.equal(String(r.board.open['merged-pr']), '7')
  })

  test('판정하지 못한 PR 은 다른 Run 의 끝난 리뷰 worker 줄이 working 으로 남았을 뿐이면 done 으로 바꾼다', () => {
    states['7'] = 'MERGED'
    states.dispatches = { d1: 'completed' }
    const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)], workers: [worker('review', 'r', 'd1', { pr: 7 })] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', true)])
  })

  test('판정하지 못한 PR 은 살아 있거나 조회하지 못한 worker 줄이 있으면 done 으로 바꾸지 않는다', () => {
    states['7'] = 'MERGED'
    states.dispatches = { live: 'running', empty: '', odd: 'unknown', gone: 'abandoned' }
    for (const dispatch of ['live', 'empty', 'odd', 'gone', 'missing']) {
      const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)], workers: [worker('review', 'r', dispatch, { pr: 7 })] }])
      assert.equal(r.code, 0, r.result.stderr)
      assert.equal(r.board.a.status, 'doing', dispatch)
    }
  })

  test('배포 워크플로가 머지 커밋을 성공으로 배포했으면 [deploy] 단계까지 끝낸다', () => {
    const sha = gitRepo()
    config({ board: { done_after: 'release' }, finish: { deploy_workflow: 'deploy.yml', deploy_branch: 'main' } })
    states['7'] = 'MERGED'
    states['merge:7'] = sha
    states.runs = [{ headSha: sha, status: 'completed', conclusion: 'success' }]
    const r = sync([{ id: 'a', status: 'doing', pr: 7, 'merged-pr': 7, stages: 'pr=1,merge=2,deploy=3,release=4', details: four.map((d, i) => (i < 2 ? { ...d, done: true } : d)) }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', true), step('3. 배포', true), step('4. 릴리스', false)])
  })

  test('배포가 끝나지 않았으면 [deploy] 단계를 그대로 둔다', () => {
    const sha = gitRepo()
    config({ board: { done_after: 'release' }, finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]', deploy_workflow: 'deploy.yml', deploy_branch: 'main' } })
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 작업', headRefName: 'feat/a' }
    states['merge:7'] = sha
    states.runs = [{ headSha: sha, status: 'in_progress', conclusion: null }]
    const r = sync([{ id: 'a', status: 'doing', pr: 7, stages: 'pr=1,merge=2,deploy=3,release=4', details: four }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', true), step('3. 배포', false), step('4. 릴리스', false)])
  })

  test('중간 PR 은 pr 칸을 비우고 merged-pr 에 쌓고 남은 일 줄을 둔다', () => {
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify({ finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]' } }))
    states['7'] = 'MERGED'
    states['info:7'] = { title: '[PROJ-1] 앞 PR', headRefName: 'feat/a' }
    states.open = [{ number: 8, title: '[PROJ-1] 뒤 PR' }]
    const r = sync([{ id: 'a', status: 'doing', pr: 7, 'merged-pr': 5, stages: 'pr=1,merge=2', details: [step('1. PR', false), step('2. 머지', false)] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal('pr' in r.board.a, false)
    assert.equal(r.board.a['merged-pr'], '5, 7')
    assert.deepEqual(r.board.a.details, [step('1. PR', true), step('2. 머지', true), step('남은 일: PR #8', false)])
  })

  test('git 워크트리 목록에 없는 worktree 칸은 done 항목도 비운다', () => {
    gitRepo()
    const r = sync([
      { id: 'gone', status: 'done', worktree: 'removed-wt' },
      { id: 'here', status: 'wait', worktree: basename(tmp) },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal('worktree' in r.board.gone, false)
    assert.equal(r.board.here.worktree, basename(tmp))
  })
})

describe('단계를 모두 끝낸 doing 항목', () => {
  test('열린 PR, 워크트리, 남은 일 줄이 없고 단계가 모두 끝났으면 done 으로 바꾼다', () => {
    states['5'] = 'CLOSED'
    const r = sync([
      { id: 'a', status: 'doing', details: [step('1. 구현', true), '✓ 2. dev 화면 확인', '참고: 배경'] },
      { id: 'closed', status: 'doing', pr: '5', details: [step('1. 정리', true)] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.equal(r.board.closed.status, 'done')
    assert.match(r.result.stdout, /board-sync: a 는 단계를 모두 끝냈고 열린 PR, 워크트리, 남은 일 줄이 없어 done 으로 바꾼다/)
  })

  test('남은 단계, 열린 PR, 남은 일 줄, 단계 없음이면 그대로 둔다', () => {
    states['8'] = 'OPEN'
    const items = [
      { id: 'left', status: 'doing', details: [step('1. 구현', true), step('2. 확인', false)] },
      { id: 'open', status: 'doing', pr: '8', details: [step('1. 구현', true)] },
      { id: 'noted', status: 'doing', details: [step('1. PR', true), step('남은 일: PR #9', false)] },
      { id: 'empty', status: 'doing', details: ['참고: 배경만 있다'] },
      { id: 'unknown', status: 'doing', pr: '99', details: [step('1. 구현', true)] },
    ]
    const before = JSON.stringify({ items })
    const r = sync(items)
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(readFileSync(board, 'utf8'), before)
  })

  test('worker 의 워크트리가 남아 있으면 그대로 둔다', () => {
    const git = (...args: string[]) => {
      const done = spawnSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
    }
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    const r = sync([
      { id: 'here', status: 'doing', worktree: basename(tmp), details: [step('1. 구현', true)] },
      { id: 'branch', status: 'doing', branch: 'main', details: [step('1. 구현', true)] },
      { id: 'gone', status: 'doing', worktree: 'removed-wt', details: [step('1. 구현', true)] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.here.status, 'doing')
    assert.equal(r.board.branch.status, 'doing')
    assert.equal(r.board.gone.status, 'done')
  })
})

describe('손으로 쓴 사건 단계', () => {
  const details = () => ['1. PR (#7 pr)', '2. 머지 (#7 merge)', '3. 배포 (#7 deploy)', '4. 반영 (#7 release)', '5. 사람이 확인'].map((text) => step(text, false))
  test('항목의 PR 과 무관하게 꼬리표의 PR 을 읽고 수동 항목의 next 도 처리한다', () => {
    states['7'] = 'MERGED'
    states['8'] = 'OPEN'
    const r = sync([
      { id: 'a', status: 'doing', pr: 8, details: details() },
      { id: 'g', status: 'doing', next: details() },
      { id: 'other', status: 'doing', details: [step('1. 머지 (#8 merge)', false)] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    for (const [id, key] of [['a', 'details'], ['g', 'next']]) {
      assert.deepEqual(r.board[id][key], details().map((d, i) => ({ ...d, done: i < 2 })))
    }
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.g.status, 'doing')
    assert.deepEqual(r.board.other.details, [step('1. 머지 (#8 merge)', false)])
  })
  test('조회 실패와 dry-run 은 완료 값을 바꾸지 않는다', () => {
    let r = sync([{ id: 'g', status: 'doing', details: details() }], [], { env: { ORCH_OUTPUT: 'short' } })
    assert.deepEqual(r.board.g.details, details())
    assert.match(r.result.stdout, /BOARD g event-skipped 2 PR #7 merge: PR 상태 조회 실패/)
    assert.match(r.result.stdout, /BOARD g remaining-events/)
    states['7'] = 'MERGED'
    r = sync([{ id: 'g', status: 'doing', details: details() }], ['--dry-run'])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.g.details, details())
    assert.match(r.result.stdout, /step g 2/)
  })
  test('머지 커밋이 포함된 배포 성공만 deploy 단계를 끝낸다', () => {
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout.trim()
    }
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'deploy')
    const sha = git('rev-parse', 'HEAD')
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify({ finish: { deploy_workflow: 'deploy.yml', deploy_branch: 'main' } }))
    states['7'] = 'MERGED'
    states['merge:7'] = sha
    for (const conclusion of ['failure', 'success']) {
      states.runs = [{ headSha: sha, status: 'completed', conclusion }]
      const r = sync([{ id: 'g', status: 'doing', details: details() }])
      assert.equal(r.code, 0, r.result.stderr)
      assert.deepEqual(r.board.g.details, details().map((d, i) => ({ ...d, done: i < (conclusion === 'success' ? 3 : 2) })))
    }
  })
})

// 사용자 결정 2026-11-24: PR 본문의 완료 근거 블록은 보드 완료를 막지 않는다. 머지 사건은 PR MERGED 로 끝난다
test('머지된 기능 PR 은 본문의 후속 검증이 대기거나 본문 조회가 실패해도 done 으로 바꾼다', () => {
  states['7'] = 'MERGED'
  const head = 'a'.repeat(40)
  states['evidence:7'] = { headRefOid: head, headRefName: 'feat/domain', body: `<!-- fos-feature-evidence -->
검증 커밋: ${head}
후속 검증: 대기 | 배포 후 smoke
<!-- /fos-feature-evidence -->` }
  const items = [{ id: 'a', status: 'doing', pr: '#7', branch: 'feat/domain', details: ['1. PR #7 머지와 검증'] }]
  const waiting = sync(items)
  assert.equal(waiting.code, 0, waiting.result.stderr)
  assert.equal(waiting.board.a.status, 'done')
  states.evidenceFails = true
  const failed = sync([{ id: 'b', status: 'doing', pr: '#7', details: ['1. PR #7 머지와 검증'] }])
  assert.equal(failed.code, 0, failed.result.stderr)
  assert.equal(failed.board.b.status, 'done')
  assert.doesNotMatch(failed.result.stdout, /근거/)
})

test('머지 사건 단계는 본문에 근거 블록이 없어도 PR MERGED 로 끝난다', () => {
  states['7'] = 'MERGED'
  states['evidence:7'] = { headRefOid: 'a'.repeat(40), headRefName: 'feat/domain', body: '' }
  const r = sync([{ id: 'e', status: 'doing', pr: '7', branch: 'feat/domain', details: ['1. 머지 (#7 merge)', '2. 수동 확인'] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.e.details[0].done, true)
  assert.doesNotMatch(r.result.stdout, /기능 완료 근거/)
})

test('이미 끝난 사건 단계가 있는 둘째 PR 은 수동 단계가 남아도 못 맞춘 머지가 아니다', () => {
  states['8'] = 'MERGED'
  const r = sync([{ id: 'm', status: 'doing', pr: '8', 'merged-pr': '7', stages: 'pr=1,merge=2', details: [step('1. PR', true), step('2. 머지', true), '3. 수동 확인'] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.m.status, 'doing')
  assert.doesNotMatch(r.result.stdout, /BOARD-UNMATCHED/)
})

test('머지 꼬리표가 모두 끝나면 후속 머지만 기록하고 열린 PR 과 남은 단계는 보존한다', () => {
  states['8'] = 'MERGED'
  states['9'] = 'OPEN'
  const details = [step('1. 머지 (#7 merge)', true), step('2. 배포 (#7 deploy)', false), step('3. 수동 확인', false)]
  const item = { id: 'm', status: 'doing', pr: '7, 8, 9', 'merged-pr': '7', details }
  const r = sync([item])
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual(r.board.m, { ...item, pr: '7, 9', 'merged-pr': '7, 8' })
  assert.doesNotMatch(r.result.stdout, /BOARD-UNMATCHED/)
  const again = run(['--board', board, '--repo', tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(load().m, r.board.m)
})

test('보드에 PR 번호가 없어도 맡은 브랜치에서 후속 머지를 찾아 기록한다', () => {
  states.list = [{ number: 8, headRefName: 'feat/a', state: 'MERGED' }]
  const details = [step('1. 머지 (#7 merge)', true), step('2. 수동 확인', false)]
  const item = { id: 'm', status: 'doing', branch: 'feat/a', details }
  const r = sync([item])
  assert.equal(r.code, 0, r.result.stderr)
  assert.deepEqual(r.board.m, { ...item, 'merged-pr': 8 })
  assert.doesNotMatch(r.result.stdout, /BOARD-UNMATCHED/)
})

test('앞 사건 근거의 PR 이 머지되어도 다음 자동 단계는 남긴다', () => {
  states['665'] = 'MERGED'
  const r = sync([{ id: 'a', status: 'doing', pr: '665', details: ['1. PR #665 구현', '2. [auto] PR4 (앞 사건: #665 merge)'] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.a.status, 'doing')
  assert.equal(r.board.a.details[0].done, true)
  assert.equal(r.board.a.details[1].done, false)
})

test('못 맞춘 머지는 기록하고 다른 PR 은 따로 남기며 꼬리표로 풀면 지운다', () => {
  states['7'] = 'MERGED'
  states['8'] = 'MERGED'
  const first = sync([{ id: 'a', status: 'doing', pr: '7', details: ['1. 확인 (앞 사건: #7 merge)'] }])
  assert.match(first.result.stdout, /BOARD-UNMATCHED a PR #7/)
  const file = join(tmp, '.orch/state/board-unmatched.json')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).items.a['7'].notified, null)
  const second = sync([{ ...first.board.a, pr: '8' }])
  assert.match(second.result.stdout, /BOARD-UNMATCHED a PR #8/)
  const fixed = sync([{ ...second.board.a, details: ['1. 머지 (#7 merge)', '2. 수동 확인'] }])
  assert.equal(fixed.code, 0, fixed.result.stderr)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).items.a), ['8'])
})

describe('갱신 필요 알림', () => {
  test('머지된 PR 번호가 든 끝나지 않은 단계를 항목 id, 단계 번호, PR 번호로 알리고 끝내지 않는다', () => {
    states['481'] = 'MERGED'
    states['9'] = 'MERGED'
    const r = sync([{ id: 'm', status: 'doing', pr: '9', 'merged-pr': '9', stages: 'pr=1,merge=2', details: [step('1. PR', true), step('2. 머지', true), '3. 릴리스 #481 반영 확인', '4. 배포 뒤 확인'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stdout, /m 갱신 필요: 3 번 단계가 머지된 PR #481 를 가리키지만 끝나지 않았다/)
    assert.notEqual((r.board.m.details as Json[])[2].done, true)
    assert.doesNotMatch(r.result.stdout, /4 번 단계/)
  })

  test('짧은 출력은 update-needed 한 줄이고 바뀐 항목 수에 세지 않는다', () => {
    states['481'] = 'MERGED'
    writeFileSync(join(tmp, 'state.json'), JSON.stringify(states))
    writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', details: ['1. 릴리스 #481 반영'] }] }))
    const r = run(['--board', board, '--repo', tmp], { env: { ORCH_OUTPUT: 'short' } })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(r.stdout.trim().split('\n'), ['BOARD a update-needed 1 PR #481', 'BOARD-SYNC 0'])
  })

  test('열린 PR 이나 사건 꼬리표, 자동 진행 표시, 이 틱이 끝내는 단계, done 항목은 알리지 않는다', () => {
    states['481'] = 'OPEN'
    states['7'] = 'MERGED'
    states['8'] = 'MERGED'
    const r = sync([
      { id: 'open', status: 'doing', details: ['1. 릴리스 #481 반영'] },
      { id: 'tag', status: 'doing', details: ['1. 릴리스 #8 반영 (#8 release)'] },
      { id: 'auto', status: 'doing', details: ['1. [auto] 릴리스 #8 반영'] },
      { id: 'legacy', status: 'doing', pr: '7', details: ['1. 구현 #7', '2. 남은 일'] },
      { id: 'closed', status: 'done', details: ['1. 릴리스 #8 반영'] },
      { id: 'evidence', status: 'doing', details: ['1. 다음 (앞 사건: #8 merge)'] },
    ])
    assert.equal(r.code, 0, r.result.stderr)
    assert.doesNotMatch(r.result.stdout, /갱신 필요/)
  })

  test('merged-pr 에 든 PR 은 조회하지 않고 머지된 것으로 본다', () => {
    const r = sync([{ id: 'a', status: 'doing', 'merged-pr': '31', details: ['1. 릴리스 #31 반영'] }])
    assert.equal(r.code, 0, r.result.stderr)
    assert.match(r.result.stdout, /a 갱신 필요: 1 번 단계가 머지된 PR #31/)
  })
})

describe('갱신 필요 알림의 반복', () => {
  const shortRun = () => run(['--board', board, '--repo', tmp], { env: { ORCH_OUTPUT: 'short' } })
  const prepare = (details: string[]) => {
    writeFileSync(join(tmp, 'state.json'), JSON.stringify(states))
    writeFileSync(board, JSON.stringify({ items: [{ id: 'a', status: 'doing', 'merged-pr': '481', details }] }))
  }

  test('같은 항목·단계·PR·글은 한 번만 알리고 dry-run 은 기록하지 않는다', () => {
    prepare(['1. 릴리스 #481 반영'])
    const dry = run(['--board', board, '--repo', tmp, '--dry-run'], { env: { ORCH_OUTPUT: 'short' } })
    assert.match(dry.stdout, /update-needed 1 PR #481/)
    assert.match(shortRun().stdout, /BOARD a update-needed 1 PR #481/)
    assert.deepEqual(shortRun().stdout.trim().split('\n'), ['BOARD-SYNC 0'])
    assert.deepEqual(shortRun().stdout.trim().split('\n'), ['BOARD-SYNC 0'])
  })

  test('단계 글이 바뀌거나 해결됐다가 다시 생기면 다시 알린다', () => {
    prepare(['1. 릴리스 #481 반영'])
    assert.match(shortRun().stdout, /update-needed 1 PR #481/)
    prepare(['1. 릴리스 #481 반영 다시'])
    assert.match(shortRun().stdout, /update-needed 1 PR #481/)
    prepare(['1. 릴리스 반영'])
    assert.doesNotMatch(shortRun().stdout, /update-needed/)
    prepare(['1. 릴리스 #481 반영 다시'])
    assert.match(shortRun().stdout, /update-needed 1 PR #481/)
  })
})
test('PR 제목의 번호는 PR 을 새로 연결할 때 빈 업무 칸에만 저장한다', () => {
  mkdirSync(join(tmp, '.orch'), { recursive: true })
  writeFileSync(join(tmp, '.orch/config.json'), JSON.stringify({ finish: { task_pattern: String.raw`\[([^\]]+)\]` } }))
  for (const supplied of [false, true]) {
    const prs = ['empty', 'kept', 'linked', 'url'].map((headRefName, i) => ({ number: i + 7, headRefName, title: '[AI-스마트홈-AI/458] 고침' }))
    states.list = prs
    const got = sync([{ id: 'empty', status: 'wait', branch: 'empty' }, { id: 'kept', status: 'wait', branch: 'kept', 'task-ref': 'P/1' }, { id: 'linked', status: 'wait', branch: 'linked', pr: 9 }, { id: 'url', status: 'wait', branch: 'url', task: 'https://x/1' }], supplied ? ['--open-prs', JSON.stringify(prs)] : [])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.empty['task-ref'], 'AI-스마트홈-AI/458'); assert.equal(got.board.kept['task-ref'], 'P/1'); assert.equal(got.board.linked['task-ref'], undefined); assert.equal(got.board.url['task-ref'], undefined)
  }
})

test('하이픈으로 시작하는 PR 업무 번호를 옵션과 구분한다', () => {
  mkdirSync(join(tmp, '.orch'), { recursive: true })
  writeFileSync(join(tmp, '.orch/config.json'), JSON.stringify({ finish: { task_pattern: String.raw`\[([^\]]+)\]` } }))
  const got = sync([{ id: 'dash', status: 'wait', branch: 'feat/dash' }], ['--open-prs', JSON.stringify([{ number: 99, headRefName: 'feat/dash', title: '[-x] 고침' }])])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.dash['task-ref'], '-x'); assert.equal(String(got.board.dash.pr), '99')
})

describe('board-sync 동시에 열린 PR', () => {
  const four = [step('1. PR', false), step('2. 머지', false), step('3. PR (wb)', false), step('4. 머지 (wb)', false)]
  const rows = (extra = {}) => [
    worker('impl', 'wa', 'd1', { pr: 7, status: 'done', endedAt: '2026-01-02' }),
    worker('follow', 'wb', 'd2', { branch: 'feat/b', pr: 9, stages: 'pr=3,merge=4', at: '2026-01-03', ...extra }),
  ]
  const item = (extra: Json = {}): Json => ({ id: 'a', status: 'doing', stages: 'pr=1,merge=2', pr: '7, 9', worktree: 'wb', branch: 'feat/b', details: four, workers: rows(), ...extra })
  const done = (...numbers: number[]) => four.map((d, i) => (numbers.includes(i + 1) ? { ...d, done: true } : d))
  const config = (body: unknown) => {
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify(body))
  }

  test('열린 PR 마다 자기 묶음의 [pr] 단계를 끝내고 pr 칸에 두 번호를 둔다', () => {
    states = { '7': 'OPEN', '9': 'OPEN' }
    const r = sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, '7, 9')
    assert.deepEqual(r.board.a.details, done(1, 3))
  })

  test('뒤 PR 만 머지되면 뒤 묶음만 끝내고 판정 함수를 부르지 않으며 pr 칸에는 앞 PR 이 남는다', () => {
    // task_pattern 이 있고 info:9 가 없으면 판정 함수를 부를 때 조회 실패로 다시 판정하게 된다. 부르지 않으면 반영된다
    config({ finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]' } })
    states = { '7': 'OPEN', '9': 'MERGED' }
    const r = sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.a.pr, 7)
    assert.equal(r.board.a['merged-pr'], 9)
    assert.deepEqual(r.board.a.details, done(1, 3, 4))
  })

  test('앞 PR 이 머지되면 마지막 PR 이라 done 이 되고 뒤 묶음도 끝난 채 남는다', () => {
    config({ finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]' } })
    states = { '7': 'MERGED', 'info:7': { title: '[PROJ-1] 작업', headRefName: 'feat/a' } }
    const r = sync([item({ pr: 7, 'merged-pr': 9, details: done(3, 4) })])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual(r.board.a.details, done(1, 2, 3, 4))
    assert.equal(r.board.a['merged-pr'], '9, 7')
  })

  test('두 PR 이 같은 틱에 머지되면 번호가 작은 PR 만 반영하고 마지막 PR 로 보지 않는다', () => {
    config({ finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]' } })
    states = { '7': 'MERGED', '9': 'MERGED', 'info:9': { title: '[PROJ-1] 작업', headRefName: 'feat/b' }, 'info:7': { title: '[PROJ-1] 작업', headRefName: 'feat/a' } }
    const r = sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.equal(r.board.a.pr, 9)
    assert.equal(r.board.a['merged-pr'], 7)
    assert.deepEqual(r.board.a.details, done(1, 2))
    states = { '7': 'MERGED', '9': 'MERGED', 'info:9': { title: '[PROJ-1] 작업', headRefName: 'feat/b' } }
    const next = run(['--board', board, '--repo', tmp])
    assert.equal(next.code, 0, next.stderr)
    assert.equal(load().a.status, 'done')
    assert.deepEqual(load().a.details, done(1, 2, 3, 4))
  })

  test('남은 PR 의 상태를 읽지 못하면 항목을 고치지 않는다', () => {
    states = { '9': 'MERGED' }
    const r = sync([item()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.deepEqual(r.board.a.details, four)
    assert.equal(r.board.a.pr, '7, 9')
    assert.equal('merged-pr' in r.board.a, false)
  })

  test('done_after 가 deploy 면 마지막으로 머지된 PR 의 배포 성공 뒤에 done 이다', () => {
    const git = (...args: string[]) => {
      const done = spawnSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
      assert.equal(done.status, 0, done.stderr)
      return done.stdout.trim()
    }
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'merge')
    const sha = git('rev-parse', 'HEAD')
    config({ board: { done_after: 'deploy' }, finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]', deploy_workflow: 'deploy.yml', deploy_branch: 'main' } })
    const five = [step('1. PR', false), step('2. 머지', false), step('3. 배포', false), step('4. PR (wb)', false), step('5. 머지 (wb)', false)]
    const base = (extra: Json = {}): Json => item({ stages: 'pr=1,merge=2,deploy=3', details: five, workers: rows({ stages: 'pr=4,merge=5' }), ...extra })
    // 뒤 PR 이 먼저 머지됐다. 앞 PR 이 열려 있으니 배포를 보지 않는다
    states = { '7': 'OPEN', '9': 'MERGED', 'merge:9': sha, 'info:7': { title: '[PROJ-1] 작업', headRefName: 'feat/a' }, runs: [{ headSha: sha, status: 'completed', conclusion: 'success' }] }
    let r = sync([base()])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual((r.board.a.details as Json[]).map((d) => d.done), [true, false, false, true, true])
    // 앞 PR 이 마지막으로 머지됐다. 배포가 끝나지 않았으면 done 이 아니다
    states = { '7': 'MERGED', 'merge:7': sha, 'info:7': { title: '[PROJ-1] 작업', headRefName: 'feat/a' }, runs: [{ headSha: sha, status: 'in_progress', conclusion: null }] }
    r = sync([{ ...(r.board.a as Json) }])
    assert.equal(r.board.a.status, 'doing')
    assert.deepEqual((r.board.a.details as Json[]).map((d) => d.done), [true, true, false, true, true])
    assert.equal(r.board.a['merged-pr'], '9, 7')
    // 배포가 성공하면 done 이다
    states = { '7': 'MERGED', 'merge:7': sha, 'info:7': { title: '[PROJ-1] 작업', headRefName: 'feat/a' }, runs: [{ headSha: sha, status: 'completed', conclusion: 'success' }] }
    r = sync([{ ...(r.board.a as Json) }])
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual((r.board.a.details as Json[]).map((d) => d.done), [true, true, true, true, true])
  })

  test('done_after 기본(merge)이면 마지막 PR 머지 때 done 이고 배포 단계는 남는다', () => {
    const five = [step('1. PR', true), step('2. 머지', false), step('3. 배포', false), step('4. PR (wb)', true), step('5. 머지 (wb)', true)]
    config({ finish: { task_pattern: '^\\[(PROJ-[0-9]+)\\]' } })
    states = { '7': 'MERGED', 'info:7': { title: '[PROJ-1] 작업', headRefName: 'feat/a' } }
    const r = sync([item({ stages: 'pr=1,merge=2,deploy=3', pr: 7, 'merged-pr': 9, details: five, workers: rows({ stages: 'pr=4,merge=5' }) })])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.status, 'done')
    assert.deepEqual((r.board.a.details as Json[]).map((d) => d.done), [true, true, false, true, true])
  })

  test('후속 줄은 자기 브랜치의 열린 PR 을 pr 칸과 줄에 잇고 앞 줄의 브랜치도 잇는다', () => {
    const open = JSON.stringify([{ number: 7, headRefName: 'feat/a', title: 'a' }, { number: 9, headRefName: 'feat/b', title: 'b' }])
    const r = sync([item({ pr: undefined, workers: [worker('impl', 'wa', 'd1', { status: 'done', endedAt: '2026-01-02' }), worker('follow', 'wb', 'd2', { branch: 'feat/b', stages: 'pr=3,merge=4', at: '2026-01-03' })] })], ['--open-prs', open])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, '9, 7')
    const linked = r.board.a.workers as Json[]
    assert.equal(linked[0].pr, 7)
    assert.equal(linked[1].pr, 9)
    assert.equal(r.board.a.branch, 'feat/b')
    assert.deepEqual(r.board.a.details, done(1, 3))
  })

  test('대표가 후속 줄로 바뀐 항목은 앞 구현 줄의 브랜치에 열린 PR 을 더한다', () => {
    const open = JSON.stringify([{ number: 7, headRefName: 'feat/a', title: 'a' }, { number: 9, headRefName: 'feat/b', title: 'b' }])
    states = { '9': 'OPEN' }
    const r = sync([item({ pr: 9, workers: [worker('impl', 'wa', 'd1', { status: 'done', endedAt: '2026-01-02' }), worker('follow', 'wb', 'd2', { branch: 'feat/b', pr: 9, stages: 'pr=3,merge=4', at: '2026-01-03' })] })], ['--open-prs', open])
    assert.equal(r.code, 0, r.result.stderr)
    assert.equal(r.board.a.pr, '9, 7')
    assert.equal((r.board.a.workers as Json[])[0].pr, 7)
    assert.equal(r.board.a.branch, 'feat/b')
    assert.deepEqual(r.board.a.details, done(1, 3))
  })

  test('후속 묶음 단계에 머지된 PR 번호가 적혀 있어도 갱신 필요 알림이 나오지 않는다', () => {
    states = { '7': 'OPEN', '9': 'MERGED' }
    const noted = [step('1. PR', false), step('2. 머지', false), step('3. PR (wb) #9', false), step('4. 머지 (wb) #9', false)]
    const r = sync([item({ pr: 7, 'merged-pr': 9, details: noted })])
    assert.equal(r.code, 0, r.result.stderr)
    assert.doesNotMatch(r.result.stdout, /갱신 필요/)
  })
})

test('옛 목표 항목도 진행 중처럼 PR 머지를 반영한다', () => {
  states['7'] = 'MERGED'
  const r = sync([{ id: 'old', status: 'goal', pr: 7, details: ['1. 구현 #7'] }])
  assert.equal(r.code, 0, r.result.stderr)
  assert.equal(r.board.old.status, 'done')
  assert.equal(r.board.old.details[0].done, true)
})

test('지운 목표 집계 옵션은 사용법 오류로 거절한다', () => {
  for (const flag of ['--goal', '--goal-items']) {
    const result = run([flag, 'x'], { spawn: true })
    assert.equal(result.code, 2)
  }
})

test('설계 PR 머지를 반영하고 같은 틱을 다시 돌려도 다음 단계는 하나다', () => {
  states['77'] = 'MERGED'
  mergeCommit('77')
  const item = { id: 'a', status: 'doing', feature: 'docs/features/a', 'feature-repo': tmp, pr: 77,
    workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 technical-design', false)] }
  const got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'doing')
  assert.equal(got.board.a['merged-pr'], 77)
  assert.equal(got.board.a.pr, undefined)
  const expected = [step('1. 기능 technical-design', true), step('2. [ask] 기능 implementation 1/1', false)]
  assert.deepEqual(got.board.a.details, expected)
  const again = run(['--board', board, '--repo', tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(load().a.details, expected)
})

test('설계 PR 머지 반영은 되돌리기 기록을 남기고, 되돌린 PR 은 다음 동기화에서 다시 반영하지 않는다', () => {
  states['77'] = 'MERGED'
  mergeCommit('77')
  const item = { id: 'a', status: 'doing', feature: 'docs/features/a', 'feature-repo': tmp, pr: 77,
    workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 technical-design', false)] }
  const got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  const record = got.board.a['auto-undo'] as Json
  assert.equal(record.kind, 'merge')
  assert.equal(record.pr, '77')
  const undo = editBoard(board, ['undo', 'a'])
  assert.equal(undo.code, 0, undo.stderr)
  assert.deepEqual(load().a.details, item.details)
  assert.equal(load().a['merged-pr'], undefined)
  const again = run(['--board', board, '--repo', tmp])
  assert.equal(again.code, 0, again.stderr)
  const after = load().a
  assert.deepEqual(after.details, item.details)
  assert.equal(after['merged-pr'], undefined)
  assert.deepEqual(after['auto-undone'], ['77'])
  assert.equal(after['auto-undo'], undefined)
})

test('반영 다음 틱의 상태 맞추기는 같은 기록에 들어가 되돌리기가 반영 전 상태로 돌린다', () => {
  states['77'] = 'MERGED'
  mergeCommit('77')
  const item = { id: 'a', status: 'doing', feature: 'docs/features/a', 'feature-repo': tmp, pr: 77,
    workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 technical-design', false)] }
  const got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'doing')
  // 다음 틱: 사람 차례([ask])만 남아 wait 로 바꾸는 쓰기가 --auto-extend 로 같은 기록에 들어간다
  const next = run(['--board', board, '--repo', tmp])
  assert.equal(next.code, 0, next.stderr)
  assert.equal(load().a.status, 'wait')
  assert.deepEqual(((load().a['auto-undo'] as Json).before as Json).fields, { status: 'doing', pr: 77, 'merged-pr': null })
  const undo = editBoard(board, ['undo', 'a'])
  assert.equal(undo.code, 0, undo.stderr)
  assert.equal(load().a.status, 'doing')
  assert.deepEqual(load().a.details, item.details)
})

test('사건 꼬리표의 머지 반영은 기록을 남기고 되돌린 머지 사건은 다시 끝내지 않는다', () => {
  const item = { id: 'a', status: 'doing', pr: 5, details: [step('1. 구현 (#5 merge)', false), step('2. 결과 확인', false)] }
  states['5'] = 'MERGED'
  const got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal((got.board.a.details as Json[])[0].done, true)
  assert.equal((got.board.a['auto-undo'] as Json).pr, '5')
  const undo = editBoard(board, ['undo', 'a'])
  assert.equal(undo.code, 0, undo.stderr)
  const again = run(['--board', board, '--repo', tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(load().a.details, item.details)
  assert.match(again.stdout + again.stderr, /event-skipped 1 PR #5 merge: 되돌린 PR|board-sync/)
})

test('한 틱에 머지 사건 PR 이 둘이면 하나만 반영하고 다음 틱에 다른 PR 을 따로 기록한다', () => {
  states['5'] = 'MERGED'
  states['6'] = 'MERGED'
  const item = { id: 'a', status: 'doing', details: [step('1. 구현 (#5 merge)', false), step('2. 후속 (#6 merge)', false), step('3. 확인', false)] }
  const got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual((got.board.a.details as Json[]).map((line) => line.done), [true, false, false])
  assert.equal((got.board.a['auto-undo'] as Json).pr, '5')
  const next = run(['--board', board, '--repo', tmp])
  assert.equal(next.code, 0, next.stderr)
  assert.deepEqual((load().a.details as Json[]).map((line) => line.done), [true, true, false])
  assert.equal((load().a['auto-undo'] as Json).pr, '6')
})

test('기능 단계를 확인하지 못한 항목만 건너뛰고 경고를 낸 뒤 다른 항목은 반영한다', () => {
  states['77'] = 'MERGED'
  mergeCommit('77')
  states['78'] = 'MERGED'
  const good = { id: 'a', status: 'doing', feature: 'docs/features/a', pr: 77,
    workers: [{ worktree: 'old-a', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 technical-design', false)] }
  // 줄이 맡은 단계 2 는 기능 단계 줄이 아니다
  const broken = { id: 'b', status: 'doing', feature: 'docs/features/b', pr: 78,
    workers: [{ worktree: 'old-b', role: 'impl', pr: 78, 'feature-steps': '1,2', status: 'done' }],
    details: [step('1. 기능 implementation 1/1', false), step('2. 수동 확인', false)] }
  const got = sync([broken, good])
  assert.equal(got.code, 0, got.result.stderr)
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP b stage-count: PR #78 /m)
  assert.equal(got.board.a['merged-pr'], 77)
  assert.deepEqual(got.board.a.details, [step('1. 기능 technical-design', true), step('2. [ask] 기능 implementation 1/1', false)])
  assert.deepEqual(got.board.b, broken)
})

test('중간 구현 PR 은 검증까지 끝내고 다음 구현 차수를 준비한다', () => {
  states['77'] = 'MERGED'
  const wait = step('1. [wait: 보류] 수동 확인', false)
  const manual = step('2. 사용자가 확인', false)
  const got = sync([{ id: 'a', status: 'doing', feature: 'docs/features/a', pr: 77,
    workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '3,4', status: 'done' }],
    details: [wait, manual, step('3. 기능 implementation 1/2', false), step('4. 기능 verify', false)] }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'doing')
  assert.deepEqual(got.board.a.details, [wait, manual, step('3. 기능 implementation 1/2', true),
    step('4. 기능 verify', true), step('5. [ask] 기능 implementation 2/2', false)])
})

test('기능의 마지막 PR 머지만 항목을 완료한다', () => {
  states['77'] = 'MERGED'
  const got = sync([{ id: 'a', status: 'doing', pr: 77, worktree: 'old',
    workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 docs-consolidate', false)] }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'done')
  assert.equal(got.board.a.worktree, undefined)
  assert.deepEqual(got.board.a.details, [step('1. 기능 docs-consolidate', true)])
})

test('스펙 PR 을 브랜치로 찾아 연결하고 머지 파일에서 기능 폴더를 읽는다', () => {
  states['77'] = 'MERGED'
  states['files:77'] = { files: [{ path: 'docs/features/a/spec.md', additions: 15 }] }
  states.list = [{ number: 77, headRefName: 'feat/spec-a', state: 'MERGED' }]
  const got = sync([{ id: 'a', status: 'doing',
    workers: [{ worktree: 'old', branch: 'feat/spec-a', role: 'impl', 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 spec', false)] }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a['merged-pr'], 77)
  assert.equal(got.board.a.feature, 'docs/features/a')
  assert.equal(got.board.a['feature-repo'], tmp)
  assert.deepEqual(got.board.a.details, [step('1. 기능 spec', true), step('2. [ask] 기능 technical-design', false)])
})

test('마지막 기능 PR 머지 뒤 완료 줄을 정리해도 수동 단계가 끝나면 항목을 닫는다', () => {
  states['77'] = 'MERGED'
  const got = sync([{ id: 'a', status: 'doing', feature: 'docs/features/a', pr: 77,
    workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 docs-consolidate', false), step('2. 수동 확인', false)] }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'doing')
  assert.equal(got.board.a['merged-pr'], 77)
  assert.equal(got.board.a['feature-final-pr'], 77)
  assert.deepEqual(got.board.a.details, [step('1. 기능 docs-consolidate', true), step('2. 수동 확인', false)])
  const closed = sync([{ ...got.board.a, details: [step('1. 기능 docs-consolidate', true), step('2. 수동 확인', true)] }])
  assert.equal(closed.code, 0, closed.result.stderr)
  assert.equal(closed.board.a.status, 'done')
  writeFileSync(board, JSON.stringify({ items: [got.board.a] }))
  const cleared = editBoard(board, ['clear-done', 'a'])
  assert.equal(cleared.code, 0, cleared.stderr)
  assert.deepEqual(load().a.details, [step('1. 수동 확인', false)])
  assert.equal(load().a['feature-final-pr'], 77)
  assert.equal((load().a.workers as Json[])[0]['feature-steps'], undefined)
  const marked = editBoard(board, ['step', 'a', '1'])
  assert.equal(marked.code, 0, marked.stderr)
  const result = run(['--board', board, '--repo', tmp])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(load().a.status, 'done')
})

test('사용자가 기능 단계 줄을 끝내도 마지막 PR 의 머지 기록이 없으면 닫지 않는다', () => {
  const got = sync([{ id: 'a', status: 'doing', feature: 'docs/features/a', 'merged-pr': 76,
    workers: [{ worktree: 'old', role: 'impl', pr: 76, 'feature-steps': '1', status: 'done' }],
    details: [step('1. 기능 verify', true), step('2. 기능 docs-consolidate', true)] }])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'doing')
})

test('PR 없는 기능 단계는 담당자의 성공 보고로만 다음 차례를 준비한다', () => {
  mkdirSync(join(tmp, 'report'))
  const initial = { id: 'a', status: 'doing', details: [step('1. 기능 spec', false)],
    workers: [worker('impl', 'report', 'd1', { 'feature-steps': '1', 'feature-report': 'pending' })] }
  states['77'] = 'MERGED'
  states.list = [{ number: 77, headRefName: 'feat/a', state: 'MERGED' }]
  for (const ends of ['{"other":"done"}', '{"d1":"lost"}']) {
    const got = sync([initial], ['--worker-ends', ends])
    assert.equal(got.code, 0, got.result.stderr)
    assert.deepEqual(got.board.a.details, initial.details)
    assert.equal(got.board.a.pr, undefined)
  }
  const got = sync([initial], ['--worker-ends', '{"d1":"done"}'])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'doing')
  assert.equal(got.board.a['merged-pr'], undefined)
  assert.equal((got.board.a.workers as Json[])[0]['feature-report'], 'done')
  const expected = [step('1. 기능 spec', true), step('2. [ask] 기능 technical-design', false)]
  assert.deepEqual(got.board.a.details, expected)
  const replay = run(['--board', board, '--repo', tmp, '--worker-ends', '{"d1":"done"}'])
  assert.equal(replay.code, 0, replay.stderr)
  assert.deepEqual(load().a.details, expected)
})

describe('사람 차례만 남은 항목', () => {
  const line = (text: string) => [step(text, false)]
  const git = (...args: string[]) => {
    const done = spawnSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
  }

  test('사람 차례만 남은 doing 은 wait 가 되고, 일이나 worker 나 열린 PR 이 있으면 doing 으로 남거나 되돌아온다', () => {
    states['7'] = 'OPEN'
    states['8'] = 'CLOSED'
    const got = sync([
      { id: 'ask', status: 'doing', details: line('1. [ask] 확인') },
      { id: 'user', status: 'doing', details: line('1. [wait: 사용자 확인] 답') },
      { id: 'reply', status: 'doing', details: line('1. [wait: ai-analysis 회신] 답') },
      { id: 'bare', status: 'doing', details: line('1. [wait] 답') },
      { id: 'baddate', status: 'doing', details: line('1. [wait: 2026-02-30 00:00] 날짜') },
      { id: 'badevent', status: 'doing', details: line('1. [wait: 사건 Bad_Name] 사건') },
      { id: 'openpr', status: 'doing', pr: 7, details: line('1. [ask] 확인') },
      { id: 'closedpr', status: 'doing', pr: 8, details: line('1. [ask] 확인') },
      { id: 'unknown', status: 'doing', pr: 99, details: line('1. [ask] 확인') },
      { id: 'working', status: 'doing', details: line('1. [ask] 확인'), workers: [worker('impl', 'w', 'd-live')] },
      { id: 'plain', status: 'doing', details: [step('1. [ask] 확인', false), step('2. 구현', false)] },
      { id: 'auto', status: 'doing', details: line('1. [auto] 구현') },
      { id: 'future', status: 'doing', details: line('1. [wait: 2099-01-01 00:00] 미래') },
      { id: 'event', status: 'doing', details: line('1. [wait: 사건 dev-eval] 배포') },
      { id: 'mixed', status: 'doing', details: [step('1. [ask] 확인', false), step('2. [wait: 2099-01-01 00:00] 미래', false)] },
      { id: 'stay', status: 'wait', details: line('1. [ask] 확인') },
      { id: 'back-worker', status: 'wait', details: line('1. [ask] 확인'), workers: [worker('impl', 'w', 'd-back')] },
      { id: 'back-tree', status: 'wait', worktree: 'old', details: line('1. [ask] 확인') },
      { id: 'back-plain', status: 'wait', details: line('1. 구현') },
      { id: 'back-auto', status: 'wait', details: line('1. [auto] 구현') },
      { id: 'stay-future', status: 'wait', details: line('1. [wait: 2099-01-01 00:00] 미래') },
      { id: 'stay-event', status: 'wait', details: line('1. [wait: 사건 dev-eval] 배포') },
      { id: 'stay-merge', status: 'wait', details: line('1. [merge] 머지') },
      { id: 'decide', status: 'decide', details: line('1. [ask] 확인') },
      { id: 'tagged', status: 'doing', details: [step('1. [ask] 확인', false), step('2. 머지 (#8 merge)', false)] },
      { id: 'finished', status: 'done', details: line('1. [ask] 확인') },
      { id: 'todo', status: 'todo', details: line('1. [ask] 확인') },
      { id: 'goal', status: 'goal', details: line('1. [ask] 확인') },
      { id: 'noprogress', status: 'wait', pr: 7 },
      { id: 'progress', status: 'wait', pr: 7, progress: '0/1' },
      { id: 'unknown-wait', status: 'wait', pr: 99, details: line('1. 구현') },
      { id: 'closing', status: 'doing', details: [step('1. [wait: 2020-01-01 00:00] 지난 시각', false), step('2. [ask] 확인', false)] },
      { id: 'only-past', status: 'doing', details: line('1. [wait: 2020-01-01 00:00] 지난 시각') },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    const expectStatus: Record<string, string> = {
      ask: 'wait', user: 'wait', reply: 'wait', bare: 'wait', baddate: 'wait', badevent: 'wait',
      openpr: 'doing', closedpr: 'wait', unknown: 'doing', working: 'doing', plain: 'doing', auto: 'doing',
      future: 'doing', event: 'doing', mixed: 'doing',
      stay: 'wait', 'back-worker': 'doing', 'back-tree': 'doing', 'back-plain': 'doing', 'back-auto': 'doing',
      'stay-future': 'wait', 'stay-event': 'wait', 'stay-merge': 'wait',
      decide: 'decide', tagged: 'doing', finished: 'done', todo: 'todo', goal: 'wait',
      noprogress: 'wait', progress: 'doing', 'unknown-wait': 'wait', closing: 'wait', 'only-past': 'doing',
    }
    for (const [id, status] of Object.entries(expectStatus)) assert.equal(got.board[id].status, status, id)
    assert.match(got.result.stdout, /ask 는 열린 단계가 모두 사람 차례이고 살아 있는 worker 와 열린 PR 이 없어 wait 로 바꾼다/)
    assert.match(got.result.stdout, /back-plain 는 사람 차례만 남은 상태가 아니어서 doing 으로 바꾼다/)
    assert.deepEqual(got.board.closing.details, [step('1. [wait: 2020-01-01 00:00] 지난 시각', true), step('2. [ask] 확인', false)])
    assert.equal((got.board['only-past'].details as Json[])[0].done, true)
    assert.equal((got.board.finished.details as Json[])[0].done, false)
  })

  test('이번 틱에 끝나는 worker 는 살아 있지 않아 사람 차례 항목을 wait 로 바꾼다', () => {
    const got = sync([{ id: 'ended', status: 'doing', details: line('1. [ask] 확인'), workers: [worker('impl', 'w', 'd-end')] }], ['--worker-ends', '{"d-end":"done"}'])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ended.status, 'wait')
    assert.equal((got.board.ended.workers as Json[])[0].status, 'done')
  })

  test('git 저장소에서 없어진 워크트리는 죽은 worker 이고 브랜치 워크트리는 살아 있다', () => {
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    git('worktree', 'add', '-q', '-b', 'feat/live', join(tmp, 'live'))
    const got = sync([
      { id: 'missing', status: 'doing', worktree: 'missing', details: line('1. [ask] 확인') },
      { id: 'live', status: 'wait', branch: 'feat/live', details: line('1. [ask] 확인') },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.missing.status, 'wait')
    assert.equal(got.board.live.status, 'doing')
  })

  test('자동 진행이 꺼지면 ask 는 사람 차례가 아니고 글 wait 는 그대로다', () => {
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify({ board: { auto_advance: false } }))
    const got = sync([
      { id: 'ask', status: 'doing', details: line('1. [ask] 확인') },
      { id: 'user', status: 'doing', details: line('1. [wait: 사용자 확인] 답') },
      { id: 'back-ask', status: 'wait', details: line('1. [ask] 확인') },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ask.status, 'doing', 'ask')
    assert.equal(got.board.user.status, 'wait', 'user')
    assert.equal(got.board['back-ask'].status, 'doing', 'back-ask')
  })

  test('자동 진행 값을 읽지 못하면 사람 차례 상태를 바꾸지 않는다', () => {
    mkdirSync(join(tmp, '.orch'), { recursive: true })
    writeFileSync(join(tmp, '.orch', 'config.json'), JSON.stringify({ board: { auto_advance: 'no' } }))
    const got = sync([{ id: 'ask', status: 'doing', details: line('1. [ask] 확인') }])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ask.status, 'doing')
    assert.match(got.result.stderr, /auto_advance/)
  })

  test('pr 칸의 뒤 PR 이 열려 있거나 상태를 읽지 못하면 사람 차례로 상태를 바꾸지 않는다', () => {
    states['7'] = 'CLOSED'
    states['8'] = 'OPEN'
    states['9'] = 'CLOSED'
    const open = sync([
      { id: 'doing', status: 'doing', pr: '7, 8', details: line('1. [ask] 확인') },
      { id: 'back', status: 'wait', pr: '7, 8', details: line('1. [ask] 확인') },
      { id: 'closed', status: 'doing', pr: '7, 9', details: line('1. [ask] 확인') },
    ])
    assert.equal(open.code, 0, open.result.stderr)
    assert.equal(open.board.doing.status, 'doing', 'doing')
    assert.equal(open.board.back.status, 'doing', 'back')
    assert.equal(open.board.closed.status, 'wait', 'closed')
    delete states['8']
    const unknown = sync([
      { id: 'doing', status: 'doing', pr: '7, 8', details: line('1. [ask] 확인') },
      { id: 'stay', status: 'wait', pr: '7, 8', details: line('1. [ask] 확인') },
    ])
    assert.equal(unknown.code, 0, unknown.result.stderr)
    assert.equal(unknown.board.doing.status, 'doing', 'unknown-doing')
    assert.equal(unknown.board.stay.status, 'wait', 'unknown-stay')
  })

  test('첫 단계 사람 wait 와 draft PR 이면 wait 유지', () => {
    states['11'] = { state: 'OPEN', isDraft: true }
    states['12'] = { state: 'OPEN', isDraft: true }
    const got = sync([
      { id: 'one', status: 'wait', pr: 11, details: line('1. [wait: 회신] 답') },
      { id: 'two', status: 'wait', pr: '11, 12', details: line('1. [ask] 확인') },
      // doing 에서 wait 로 내리는 조건은 draft 여도 그대로다. 열린 PR 이 있으면 doing 으로 남는다
      { id: 'doing', status: 'doing', pr: 11, details: line('1. [wait: 회신] 답') },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.one.status, 'wait', 'one')
    assert.equal(got.board.two.status, 'wait', 'two')
    assert.equal(got.board.doing.status, 'doing', 'doing')
  })

  test('첫 단계 사람 wait 와 ready PR 이면 doing', () => {
    states['11'] = { state: 'OPEN', isDraft: true }
    states['13'] = { state: 'OPEN', isDraft: false }
    const got = sync([
      { id: 'ready', status: 'wait', pr: 13, details: line('1. [wait: 회신] 답') },
      { id: 'mixed', status: 'wait', pr: '11, 13', details: line('1. [wait: 회신] 답') },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.ready.status, 'doing', 'ready')
    assert.equal(got.board.mixed.status, 'doing', 'mixed')
  })

  test('첫 단계 사람 wait 와 뒤 작업 단계면 wait 유지', () => {
    const got = sync([
      { id: 'plain', status: 'wait', details: [step('1. [wait: 회신] 답', false), step('2. 구현', false)] },
      { id: 'auto', status: 'wait', details: [step('1. [wait: 회신] 답', false), step('2. [auto] 구현', false)] },
      { id: 'after-done', status: 'wait', details: [step('1. 구현', true), step('2. [wait: 회신] 답', false), step('3. 이어서 구현', false)] },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.plain.status, 'wait', 'plain')
    assert.equal(got.board.auto.status, 'wait', 'auto')
    assert.equal(got.board['after-done'].status, 'wait', 'after-done')
  })

  test('살아 있는 worker 가 있으면 doing', () => {
    states['11'] = { state: 'OPEN', isDraft: true }
    const got = sync([
      { id: 'live', status: 'wait', pr: 11, details: [step('1. [wait: 회신] 답', false), step('2. 구현', false)], workers: [worker('impl', 'w', 'd-live')] },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.live.status, 'doing')
  })

  test('첫 단계가 작업 단계면 지금처럼 doing', () => {
    states['11'] = { state: 'OPEN', isDraft: true }
    const got = sync([
      { id: 'work', status: 'wait', details: line('1. 구현') },
      { id: 'work-draft', status: 'wait', pr: 11, details: line('1. 구현') },
      { id: 'reordered', status: 'wait', details: [step('2. [wait: 회신] 답', false), step('1. 구현', false)] },
    ])
    assert.equal(got.code, 0, got.result.stderr)
    assert.equal(got.board.work.status, 'doing', 'work')
    assert.equal(got.board['work-draft'].status, 'doing', 'work-draft')
    assert.equal(got.board.reordered.status, 'doing', 'reordered')
  })

  test('기능 머지 틱은 doing 으로 남고, 다음 틱에 사람 차례만 남으면 wait 가 된다', () => {
    states['77'] = 'MERGED'
    mergeCommit('77')
    const item = { id: 'a', status: 'doing', feature: 'docs/features/a', 'feature-repo': tmp, pr: 77,
      workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
      details: [step('1. 기능 technical-design', false)] }
    const first = sync([item])
    assert.equal(first.code, 0, first.result.stderr)
    assert.equal(first.board.a.status, 'doing')
    const expected = [step('1. 기능 technical-design', true), step('2. [ask] 기능 implementation 1/1', false)]
    assert.deepEqual(first.board.a.details, expected)
    const again = sync([first.board.a])
    assert.equal(again.code, 0, again.result.stderr)
    assert.equal(again.board.a.status, 'wait')
    assert.deepEqual(again.board.a.details, expected)
  })
})

// 여기부터 PR 줄(docs/features/board-feature-pr-rows 의 REQ2, REQ6). 설계 머지의 PR 나눔 표로 줄을 만들고 줄의 PR 머지를 반영한다
const ROW_SPEC = ['# 기능', '', '## 요구사항과 인수 조건', '', '| ID | 요구사항 | 인수 조건 |', '| --- | --- | --- |', '| REQ1 | 저장 | 저장된다 |', '| REQ2 | 화면 | 보인다 |', ''].join('\n')
const rowDesign = (...rows: string[]) => ['# 설계', '', '## PR 나눔', '', '| 번호 | 이름 | 맡는 요구사항 | 앞 PR |', '| --- | --- | --- | --- |', ...rows, ''].join('\n')
const designWorkerItem = () => ({ id: 'a', status: 'doing', feature: 'docs/features/a', 'feature-repo': tmp, pr: 77,
  workers: [{ worktree: 'old', role: 'impl', pr: 77, 'feature-steps': '1', status: 'done' }],
  details: [step('1. 기능 technical-design', false)] })
const rowsOf = (item: Json) => (item['pr-rows'] ?? []) as { id: string; number: number | null; name: string; status: string; prs: { number: number; merged?: boolean }[] }[]
// 설계 PR #77 이 머지돼 PR 줄 둘(저장, 화면)이 생긴 보드
function boardWithRows(): Json {
  states['77'] = 'MERGED'
  mergeCommit('77', { 'docs/features/a/spec.md': ROW_SPEC, 'docs/features/a/design.md': rowDesign('| 1 | 저장 | REQ1 | - |', '| 2 | 화면 | REQ2 | 1 |') })
  const got = sync([designWorkerItem()])
  assert.equal(got.code, 0, got.result.stderr)
  return got.board.a
}

test('PR 나눔 표가 있는 설계 PR 이 머지되면 표의 PR 마다 줄이 생기고 구현 단계 줄은 따로 생기지 않는다', () => {
  states['77'] = 'MERGED'
  const commit = mergeCommit('77', { 'docs/features/a/spec.md': ROW_SPEC, 'docs/features/a/design.md': rowDesign('| 1 | 저장 | REQ1 | - |', '| 2 | 화면 | REQ2 | 1 |') })
  const got = sync([designWorkerItem()])
  assert.equal(got.code, 0, got.result.stderr)
  assert.match(got.result.stdout, /^BOARD-PR-ROWS a created PR1 저장, PR2 화면$/m)
  assert.deepEqual(rowsOf(got.board.a).map((row) => [row.number, row.name, row.status]), [[1, '저장', '계획 전'], [2, '화면', '차례 전']])
  assert.deepEqual(got.board.a.details, [step('1. 기능 technical-design', true)])
  assert.equal(got.board.a['pr-rows-design'], commit)
  assert.equal(got.board.a['merged-pr'], 77)
  assert.equal(got.board.a.status, 'doing')
  // 같은 머지를 다시 봐도 줄을 두 번 만들지 않는다
  const again = run(['--board', board, '--repo', tmp])
  assert.equal(again.code, 0, again.stderr)
  assert.equal(rowsOf(load().a).length, 2)
})

test('표가 하나짜리여도 PR 줄 하나가 생기고, 표가 없는 설계는 예전처럼 구현 단계 줄이 생긴다', () => {
  states['77'] = 'MERGED'
  mergeCommit('77', { 'docs/features/a/spec.md': ROW_SPEC, 'docs/features/a/design.md': rowDesign('| 1 | 전체 | REQ1, REQ2 | - |') })
  const one = sync([designWorkerItem()])
  assert.deepEqual(rowsOf(one.board.a).map((row) => row.name), ['전체'])
  states['78'] = 'MERGED'
  mergeCommit('78', { 'docs/features/b/spec.md': ROW_SPEC, 'docs/features/b/design.md': '# 설계\n\n## 검증 전략\n\n본다.\n' })
  const none = sync([{ ...designWorkerItem(), id: 'b', feature: 'docs/features/b', pr: 78, workers: [{ worktree: 'old', role: 'impl', pr: 78, 'feature-steps': '1', status: 'done' }] }])
  assert.equal(none.board.b['pr-rows'], undefined)
  assert.deepEqual(none.board.b.details, [step('1. 기능 technical-design', true), step('2. [ask] 기능 implementation 1/1', false)])
})

for (const scenario of [
  { name: '보드 맞추기가 설계와 첫 구현을 함께 머지한 PR을 PR1에 걸면 PR2의 차례가 온다', second: true, open: false, status: 'doing' },
  { name: '보드 맞추기가 줄 하나짜리 설계와 구현 머지를 반영하면 항목도 완료된다', second: false, open: false, status: 'done' },
  { name: '보드 맞추기가 PR1을 머지해도 일반 확인 단계가 남으면 항목을 계속 진행한다', second: false, open: true, status: 'doing' },
]) {
  test(scenario.name, () => {
    states['77'] = 'MERGED'
    const table = scenario.second ? ['| 1 | 저장 | REQ1 | - |', '| 2 | 화면 | REQ2 | 1 |'] : ['| 1 | 전체 | REQ1, REQ2 | - |']
    mergeCommit('77', { 'docs/features/a/spec.md': ROW_SPEC, 'docs/features/a/design.md': rowDesign(...table) })
    const entry = designWorkerItem()
    entry.workers[0]['feature-steps'] = '1,2'
    entry.details.push(step(`2. 기능 implementation 1/${scenario.second ? 2 : 1}`, false))
    if (scenario.open) entry.details.push(step('3. 배포 뒤 확인', false))
    const result = sync([entry])
    assert.equal(result.code, 0, result.result.stderr)
    const saved = result.board.a
    assert.deepEqual(rowsOf(saved).map((row) => row.status), scenario.second ? ['머지됨', '계획 전'] : ['머지됨'])
    assert.deepEqual(rowsOf(saved)[0].prs, [{ repo: tmp, number: 77, merged: true }])
    assert.equal(saved.status, scenario.status)
    assert.equal(saved['feature-final-pr'], scenario.status === 'done' ? 77 : undefined)
  })
}

test('PR 나눔 표가 깨졌거나 머지 커밋을 읽지 못하면 그 항목만 건너뛰고 이유를 알리며, 고친 뒤 다시 읽는다', () => {
  states['77'] = 'MERGED'
  mergeCommit('77', { 'docs/features/a/spec.md': ROW_SPEC, 'docs/features/a/design.md': rowDesign('| 1 | 저장 | REQ9 | - |') })
  const broken = sync([designWorkerItem()])
  assert.equal(broken.code, 0, broken.result.stderr)
  assert.match(broken.result.stdout, /^BOARD-SYNC-SKIP a design-invalid: PR #77 의 설계 문서에서 PR 나눔 표를 읽지 못했다/m)
  assert.deepEqual(broken.board.a.details, [step('1. 기능 technical-design', false)])
  assert.equal(broken.board.a['pr-rows'], undefined)
  // 머지 커밋 조회가 실패한 틱
  delete states['merge:77']
  const unreadable = sync([designWorkerItem()])
  assert.match(unreadable.result.stdout, /^BOARD-SYNC-SKIP a design-unreadable: PR #77 의 머지 커밋을 조회하지 못했다/m)
  assert.equal(unreadable.board.a['pr-rows'], undefined)
  // 다음 틱에 정상으로 읽으면 줄이 생긴다
  mergeCommit('77', { 'docs/features/a/design.md': rowDesign('| 1 | 저장 | REQ1, REQ2 | - |') })
  const fixed = sync([designWorkerItem()])
  assert.deepEqual(rowsOf(fixed.board.a).map((row) => row.name), ['저장'])
})

test('PR 줄에 배정된 worker 의 브랜치에 열린 PR 은 그 줄에 걸리고, 머지되면 줄이 머지됨이 되고 다음 줄의 차례가 온다', () => {
  const item = boardWithRows()
  item.workers = [...(item.workers as Json[]), { ...worker('impl', 'w1', 'd1', { branch: 'feat/save' }), 'pr-row': 'r1' }]
  states['101'] = 'OPEN'
  states.list = [{ number: 101, headRefName: 'feat/save', state: 'OPEN' }]
  const linked = sync([item], ['--open-prs', JSON.stringify([{ number: 101, headRefName: 'feat/save', title: 'x' }])])
  assert.equal(linked.code, 0, linked.result.stderr)
  assert.deepEqual(rowsOf(linked.board.a)[0].prs.map((pr) => pr.number), [101])
  states['101'] = 'MERGED'
  states.list = []
  const merged = sync([linked.board.a])
  assert.equal(merged.code, 0, merged.result.stderr)
  const rows = rowsOf(merged.board.a)
  assert.deepEqual(rows.map((row) => row.status), ['머지됨', '계획 전'])
  assert.equal(merged.board.a['merged-pr'], '77, 101')
  assert.equal(merged.board.a.status, 'doing')
  assert.equal((merged.board.a['auto-undo'] as Json).pr, '101')
})

test('항목의 pr 칸에 먼저 적힌 PR 도 PR 줄에 배정된 worker 의 브랜치 것이면 그 줄에 걸린다', () => {
  const item = boardWithRows()
  item.pr = 101
  item.workers = [...(item.workers as Json[]), { ...worker('impl', 'w1', 'd1', { branch: 'feat/save' }), 'pr-row': 'r1' }]
  states['101'] = 'OPEN'
  states.list = [{ number: 101, headRefName: 'feat/save', state: 'OPEN' }]
  const linked = sync([item], ['--open-prs', JSON.stringify([{ number: 101, headRefName: 'feat/save', title: 'x' }])])
  assert.equal(linked.code, 0, linked.result.stderr)
  assert.deepEqual(rowsOf(linked.board.a)[0].prs.map((pr) => pr.number), [101])
})

test('PR 줄 worker 의 PR 을 처음 찾았을 때 이미 머지돼 있어도 항목을 끝내지 않고, 다음 실행에서 그 줄만 머지됨으로 바꾼다', () => {
  const item = boardWithRows()
  item.workers = [...(item.workers as Json[]), { ...worker('impl', 'w1', 'd1', { branch: 'feat/save' }), 'pr-row': 'r1' }]
  states['101'] = 'MERGED'
  states.list = [{ number: 101, headRefName: 'feat/save', state: 'MERGED' }]
  const first = sync([item])
  assert.equal(first.code, 0, first.result.stderr)
  assert.equal(first.board.a.status, 'doing')
  assert.deepEqual(rowsOf(first.board.a)[0].prs.map((pr) => pr.number), [101])
  const second = sync([first.board.a])
  assert.equal(second.code, 0, second.result.stderr)
  assert.deepEqual(rowsOf(second.board.a).map((row) => row.status), ['머지됨', '계획 전'])
  assert.equal(second.board.a.status, 'doing')
})

test('표에서 줄이 빠져 배정이 풀린 worker 의 PR 이 머지돼도 미머지 PR 줄이 남은 항목을 끝내지 않고 줄에 배정하라고 알린다', () => {
  const item = boardWithRows()
  item.workers = [...(item.workers as Json[]), { ...worker('impl', 'w1', 'd1', { branch: 'feat/gone' }), 'pr-row-lost': true }]
  states['101'] = 'MERGED'
  states.list = [{ number: 101, headRefName: 'feat/gone', state: 'MERGED' }]
  let got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  got = sync([got.board.a])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'doing')
  assert.deepEqual(rowsOf(got.board.a).map((row) => row.status), ['계획 전', '차례 전'])
  assert.match(got.result.stdout, /^BOARD-SYNC-SKIP a pr-row-unlinked: 머지된 PR #101 /m)
})

test('어느 줄에도 걸리지 않은 머지 PR 이 앞에 있어도 PR 줄에 걸린 뒤 PR 의 머지는 반영하고, 걸리지 않은 PR 은 계속 알린다', () => {
  const item = boardWithRows()
  const rows = rowsOf(item)
  rows[0].prs = [{ number: 102 }]
  item.pr = '101, 102'
  item.workers = [...(item.workers as Json[]), { ...worker('impl', 'w0', 'd0', { branch: 'feat/old', pr: 101, status: 'done' }), 'pr-row-lost': true },
    { ...worker('impl', 'w1', 'd1', { branch: 'feat/save', pr: 102, status: 'done' }), 'pr-row': 'r1' }]
  states['101'] = 'MERGED'
  states['102'] = 'MERGED'
  const got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(rowsOf(got.board.a).map((row) => row.status), ['머지됨', '계획 전'])
  assert.match(got.result.stdout, /BOARD-SYNC-SKIP a pr-row-unlinked: 머지된 PR #101/)
  assert.equal(got.board.a.status, 'doing')
})

test('마지막 PR 줄의 PR 이 머지되면 항목이 done 이 된다', () => {
  const item = boardWithRows()
  const rows = rowsOf(item)
  rows[0].prs = [{ number: 101, merged: true }]
  rows[0].status = '머지됨'
  rows[1].prs = [{ number: 102 }]
  item.pr = 102
  item['merged-pr'] = '77, 101'
  item.workers = [...(item.workers as Json[]), { ...worker('impl', 'w2', 'd2', { branch: 'feat/view', pr: 102, status: 'done' }), 'pr-row': 'r2' }]
  states['102'] = 'MERGED'
  const got = sync([item])
  assert.equal(got.code, 0, got.result.stderr)
  assert.deepEqual(rowsOf(got.board.a).map((row) => row.status), ['머지됨', '머지됨'])
  assert.equal(got.board.a.status, 'done')
})

test('마지막 PR 줄이 머지될 때 일반 단계가 남아 있으면 doing 으로 두고, 그 단계를 끝낸 뒤 다시 맞추면 done 이 된다', () => {
  const item = boardWithRows()
  const rows = rowsOf(item)
  rows[0].prs = [{ number: 101, merged: true }]
  rows[0].status = '머지됨'
  rows[1].prs = [{ number: 102 }]
  item.pr = 102
  item['merged-pr'] = '77, 101'
  item.details = [...(item.details as Json[]), step('2. 배포 뒤 수동 확인', false)]
  item.workers = [...(item.workers as Json[]), { ...worker('impl', 'w2', 'd2', { branch: 'feat/view', pr: 102, status: 'done' }), 'pr-row': 'r2' }]
  states['102'] = 'MERGED'
  const merged = sync([item])
  assert.equal(merged.code, 0, merged.result.stderr)
  assert.deepEqual(rowsOf(merged.board.a).map((row) => row.status), ['머지됨', '머지됨'])
  assert.equal(merged.board.a.status, 'doing')
  const left = merged.board.a
  left.details = (left.details as Json[]).map((one) => ({ ...one, done: true }))
  const got = sync([left])
  assert.equal(got.code, 0, got.result.stderr)
  assert.equal(got.board.a.status, 'done')
})
