// 보드 경로 설정(finish.board)을 읽는 호출부들. GitHub 는 작업 폴더 state.json 의 메모리 모델(fixtures/board-github.ts)이 답한다.
// 명령은 모두 테스트 프로세스에서 main 을 부른다(tests/helpers/in-process.ts). 루프가 띄우는 board-sync 와 board-follow 도 같은 프로세스에서 부른다.
// gh, git, ps 는 프로세스를 띄우지 않는 가짜가 받는다. 포트를 거치지 않은 gh 호출과 가짜가 모르는 명령은 테스트가 끝날 때 없는지 본다.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { readBoard, registerBoard } from '../../lib/board/board.ts'
import { collectStages, movementSettings } from '../../lib/advance/movement.ts'
import { context, initialState } from './context.ts'
import type { StepContext } from './context.ts'
import { syncBoard } from './board.ts'
import { withGitHub } from '../../lib/github/port.ts'
import { withRunAsync } from '../../lib/proc.ts'
import { BoardGitHub } from '../../../tests/fixtures/board-github.ts'
import { inprocAsyncRunner } from '../../../tests/fixtures/orch-script-inproc.ts'
import { raceWrites } from '../../../tests/fixtures/board-write-race.ts'
import { main as boardSync } from '../../board/board-sync.ts'
import { main as boardRelease } from '../../board/board-release.ts'
import { main as orchPaths } from '../../paths/orch_paths.ts'
import { main as handoffCleanup } from '../../cleanup/handoff-cleanup.ts'
import { main as orchStatus } from '../../status/orch-status.ts'
import { withRun } from '../../lib/proc.ts'
import type { RunOptions, RunResult } from '../../lib/proc.ts'
import { inProcess } from '../../../tests/helpers/in-process.ts'
import { fakePs } from '../../../tests/helpers/fake-ps.ts'
import { repoGit } from '../../../tests/helpers/repo-git.ts'

// PR 7 은 머지됐고 열린 PR 목록과 그 밖의 PR 목록은 비었다
const GITHUB_STATE = { '7': 'MERGED', list: [], open: [] }
// 포트를 거치지 않은 gh 호출과 가짜가 모르는 명령. 테스트가 끝날 때 비었는지 본다
let stray: string[][] = []
const trap = (argv: string[]): RunResult => (stray.push(argv), { code: 1, stdout: '', stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(' ')}\n`, timedOut: false })
const fakes = (argv: string[], opts: RunOptions = {}): RunResult => repoGit(fakePs(trap))(argv, opts)

let repo: string
let chosen: string
let fallback: string
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  saved = { ...process.env }
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'board-callers-')))
  chosen = join(repo, 'chosen.json')
  fallback = join(repo, '.orch/board.json')
  mkdirSync(join(repo, '.orch'))
  process.env.HOME = repo
  delete process.env.ORCH_DIR
  process.env.GIT_CEILING_DIRECTORIES = repo
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ finish: { board: 'chosen.json' } }))
  writeFileSync(fallback, JSON.stringify({ items: [{ id: 'fallback', status: 'doing', details: ['1. 기본 보드'] }] }))
  writeFileSync(join(repo, 'state.json'), JSON.stringify(GITHUB_STATE))
  process.env.GH = 'gh'
  stray = []
})
afterEach(() => {
  const calls = stray.map((argv) => argv.join(' ')).join('\n')
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(repo, { recursive: true, force: true })
  assert.equal(calls, '', '포트를 거치지 않은 gh 호출과 모르는 명령이 없다')
})
const MAINS: Record<string, (argv: string[]) => number | Promise<number>> = {
  'board/board-sync': boardSync,
  'board/board-release': boardRelease,
  'paths/orch_paths': orchPaths,
  'cleanup/handoff-cleanup': handoffCleanup,
  'status/orch-status': orchStatus,
}
// 명령의 main 을 이 프로세스에서 부른다. GitHub 는 작업 폴더 state.json 의 메모리 모델이 답한다
async function cli(script: string, args: string[] = []) {
  const done = await inProcess(() => github(() => MAINS[script](args)), { cwd: repo, runner: (argv, opts) => fakes(argv, opts) })
  return { status: done.code, stdout: done.stdout, stderr: done.stderr }
}
// 같은 프로세스 호출을 작업 폴더 state.json 의 메모리 모델로 돌린다
function github<T>(action: () => T): T {
  return withGitHub(new BoardGitHub(JSON.parse(readFileSync(join(repo, 'state.json'), 'utf8')), repo), action)
}
// 루프의 보드 동기화는 board-sync, board-follow 를 runAsync 자식으로 띄운다. 그 main 을 같은 프로세스의 메모리 모델 안에서 부른다
const loopSync = (ctx: StepContext) =>
  github(() =>
    withRun(fakes, () =>
      withRunAsync(
        inprocAsyncRunner(async (argv, opts) => fakes(argv, opts)),
        () => syncBoard(ctx, initialState()),
      ),
    ),
  )
const register = (...args: Parameters<typeof registerBoard>) => github(() => withRun(fakes, () => registerBoard(...args)))
function board(items: Record<string, unknown>[]) {
  writeFileSync(chosen, JSON.stringify({ items }))
}
function items() {
  return JSON.parse(readFileSync(chosen, 'utf8')).items
}

for (const [script, args, prefix] of [
  ['board/board-sync', ['--repo'], 'board-sync'],
  ['board/board-release', ['--repo', '--pr', '1'], 'board-release'],
  ['paths/orch_paths', ['--repo', 'board'], 'orch_paths'],
  ['cleanup/handoff-cleanup', ['--repo'], 'handoff-cleanup'],
] as const) {
  for (const invalid of ['number', 'broken'] as const) {
    test(`${script}: ${invalid} 설정 오류는 한 줄과 종료 코드 2 이며 기본 보드를 고치지 않는다`, async () => {
      const before = readFileSync(fallback, 'utf8')
      writeFileSync(join(repo, '.orch/config.json'), invalid === 'number' ? JSON.stringify({ finish: { board: 3 } }) : '{broken')
      const argv = args.flatMap((arg) => (arg === '--repo' ? [arg, repo] : [arg]))
      const done = await cli(script, argv)
      assert.equal(done.status, 2, done.stderr)
      assert.equal(done.stderr.trim().split('\n').length, 1, done.stderr)
      assert.match(done.stderr, new RegExp(`^${prefix}: `))
      assert.match(done.stderr, invalid === 'number' ? /finish.board 는 문자열이어야 한다/ : /설정 파일을 읽지 못했다/)
      assert.equal(done.stdout, '')
      assert.equal(readFileSync(fallback, 'utf8'), before)
    })
  }
}

test('sync, release, paths 는 설정 보드만 읽거나 고친다', async () => {
  const original = readFileSync(fallback, 'utf8')
  board([{ id: 'sync', status: 'doing', pr: '#7', details: ['1. 구현 #7'] }])
  let done = await cli('board/board-sync', ['--repo', repo])
  assert.equal(done.status, 0, done.stderr)
  assert.equal(items()[0].status, 'done')
  board([{ id: 'release', status: 'doing', pr: '#7', stages: 'release=1', details: ['1. 릴리스', '남은 일: 옛 줄'] }])
  done = await cli('board/board-release', ['--repo', repo, '--pr', '7'])
  assert.equal(done.status, 0, done.stderr)
  assert.equal(items()[0].status, 'done')
  done = await cli('paths/orch_paths', ['--repo', repo, 'board'])
  assert.equal(done.status, 0, done.stderr)
  assert.equal(done.stdout.trim(), chosen)
  assert.equal(readFileSync(fallback, 'utf8'), original)
})

test('기본 보드가 없어도 루프가 지정 보드의 동기화를 실행한다', async () => {
  rmSync(fallback)
  board([{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현 #7'] }])
  const ctx: StepContext = { ...context(repo, undefined, undefined), tick: 1, runs: [], primary: null, loaded: null, previous: {}, lookup: { runs: [], rows: new Map() }, completions: new Map() }
  const result = await loopSync(ctx)
  assert.deepEqual(result.errors, { board: null })
  assert.equal(items()[0].status, 'done')
  assert.equal(existsSync(fallback), false)
})

test('루프가 이미 읽은 dispatch 끝남을 보드 줄에 넘긴다', async () => {
  board([{ id: 'a', status: 'done', workers: [{ role: 'review', worktree: 'r', dispatch: 'd', status: 'working', at: '2026-01-01', pr: 7 }] }])
  const ctx: StepContext = {
    ...context(repo, undefined, undefined),
    tick: 1,
    runs: [{ run: 'run1' } as any],
    primary: null,
    loaded: null,
    previous: {},
    lookup: { runs: [], rows: new Map([['run1', { ok: true, rows: [{ dispatchId: 'd', projection: { outcome: 'succeeded' } }] }]]) },
    completions: new Map(),
  }
  const result = await loopSync(ctx)
  assert.deepEqual(result.errors, { board: null })
  assert.equal(items()[0].workers[0].status, 'done')
})

// 같은 보드로 틱을 이어서 돌린다. 줄은 임시 상태(liveness exited)에서 lost 로 적히고, 다음 틱의 Orca 행이 줄을 고친다
test('루프가 띄운 직후 잠깐 끊김으로 적은 줄을 다음 틱에 되살리고 진짜 끊긴 줄은 끊김으로 둔다', async () => {
  const workers = ['live', 'ok', 'dead'].map((name) => ({ role: 'impl', worktree: name, dispatch: `d-${name}`, status: 'working', at: '2026-01-01', pr: null }))
  board([{ id: 'a', status: 'doing', details: ['1. 남음'], workers }])
  const tick = async (rows: Record<string, unknown>[]) => {
    const ctx: StepContext = {
      ...context(repo, undefined, undefined),
      tick: 1,
      runs: [{ run: 'run1' } as any],
      primary: null,
      loaded: null,
      previous: {},
      lookup: { runs: [], rows: new Map([['run1', { ok: true, rows }]]) },
      completions: new Map(),
    }
    assert.deepEqual((await loopSync(ctx)).errors, { board: null })
    return (items()[0].workers as Record<string, unknown>[]).map((row) => row.status)
  }
  const open = (name: string, verdict: string) => ({ dispatchId: `d-${name}`, dispatchStatus: 'dispatched', workerState: 'ready', projection: { outcome: 'in_progress', liveness: { verdict } } })
  // 1틱: 띄운 직후 세 줄 모두 프로세스가 잠깐 exited 로 보여 lost 로 적힌다
  assert.deepEqual(await tick(['live', 'ok', 'dead'].map((name) => open(name, 'exited'))), ['lost', 'lost', 'lost'])
  // 2틱: 첫 줄은 live 로 돌아왔고, 둘째 줄은 succeeded 로 끝났고, 셋째 줄은 터미널이 닫혀 dispatch 가 failed 로 닫혔다
  assert.deepEqual(
    await tick([
      open('live', 'live'),
      { dispatchId: 'd-ok', dispatchStatus: 'completed', workerState: 'succeeded', projection: { outcome: 'succeeded', liveness: { verdict: 'exited' } } },
      { dispatchId: 'd-dead', dispatchStatus: 'failed', workerState: 'failed', projection: { outcome: 'failed', liveness: { verdict: 'exited' } } },
    ]),
    ['working', 'done', 'lost'],
  )
  // 3틱: 다시 보아도 되살린 줄이 흔들리지 않고 진짜 끊긴 줄은 끊김으로 남는다
  assert.deepEqual(
    await tick([
      open('live', 'live'),
      { dispatchId: 'd-ok', dispatchStatus: 'completed', workerState: 'succeeded', projection: { outcome: 'succeeded' } },
      { dispatchId: 'd-dead', dispatchStatus: 'failed', workerState: 'failed', projection: { outcome: 'failed' } },
    ]),
    ['working', 'done', 'lost'],
  )
})

test('단계 멈춤 조회와 등록도 지정 보드를 쓰고 기본 보드 글은 보존한다', () => {
  const original = readFileSync(fallback, 'utf8')
  board([{ id: 'a', status: 'doing', branch: 'feat/x', details: [{ text: '1. 구현', done: false }] }])
  assert.equal(github(() => collectStages(repo, new Set(), movementSettings(repo), Date.now()))[0].id, 'a')
  const spec = join(repo, 'spec.md')
  writeFileSync(spec, '# 다음 작업\n보드 항목 id: a\n')
  register(repo, spec, join(repo, 'wt'), 'a', 'feat/x')
  assert.equal(items()[0].worktree, 'wt')
  assert.equal(readFileSync(fallback, 'utf8'), original)
})

test('status 는 지정 보드를 세고 잘못된 경로 설정은 SKIP-BOARD 로 알린다', async () => {
  board([{ id: 'a', status: 'decide', details: ['정할 것'] }])
  let done = await cli('status/orch-status', ['--repo', repo])
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /BOARD doing=0 decide=1/)
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ finish: { board: 42 } }))
  done = await cli('status/orch-status', ['--repo', repo])
  assert.equal(done.status, 1)
  assert.match(done.stdout, /SKIP-BOARD finish.board 는 문자열이어야 한다/)
})

test('done 항목 다시 열기도 거절 뒤 새 글과 완료 값을 읽어 한 번 재시도한다', () => {
  board([{ id: 'a', status: 'done', details: [{ text: '1. 구현', done: true }] }])
  const spec = join(repo, 'spec.md')
  writeFileSync(spec, '# 다음 PR\n보드 항목 id: a\n')
  const race = raceWrites()
  try {
    register(repo, spec, join(repo, 'wt'), 'a', 'feat/x')
  } finally {
    race.restore()
  }
  assert.match(items()[0].details[0].text, /사용자가 고친 글/)
  assert.equal(items()[0].details[0].done, true)
  assert.equal(items()[0].details[1].text.startsWith('2.'), true)
})

test('앞 PR 이 머지돼 단계가 모두 끝난 항목에 새 브랜치 worker 를 띄우면 새 PR 단계를 잇고, 같은 브랜치 재시도는 더하지 않는다', () => {
  const done = (text: string) => ({ text, done: true })
  board([{ id: 'a', status: 'doing', branch: 'feat/pr1', worktree: 'wt1', 'merged-pr': '7', stages: 'pr=1,merge=2', details: [done('1. PR'), done('2. 머지'), '남은 일: PR2'] }])
  const spec = join(repo, 'spec.md')
  writeFileSync(spec, '# PR2\n보드 항목 id: a\n')
  register(repo, spec, join(repo, 'wt2'), 'a', 'feat/pr2')
  const row = items()[0]
  assert.equal(row.branch, 'feat/pr2')
  // 다시 연 단계는 지금 기본 단계(「PR 머지」 한 줄)다
  assert.equal(row.stages, 'merge=3')
  assert.deepEqual(
    row.details.slice(0, 2).map((d: { done: boolean }) => d.done),
    [true, true],
  )
  assert.equal(row.details.length, 3)
  assert.deepEqual(row.details[2], { text: '3. PR 머지', done: false })
  register(repo, spec, join(repo, 'wt2'), 'a', 'feat/pr2')
  assert.equal(items()[0].details.length, 3)
  assert.equal(items()[0].stages, 'merge=3')
})

test('끝나지 않은 단계가 남았거나 merged-pr 이 없는 항목은 새 브랜치여도 단계를 더하지 않는다', () => {
  const spec = join(repo, 'spec.md')
  writeFileSync(spec, '# PR2\n보드 항목 id: a\n')
  board([
    {
      id: 'a',
      status: 'doing',
      branch: 'feat/pr1',
      'merged-pr': '7',
      stages: 'pr=1,merge=2',
      details: [
        { text: '1. PR', done: true },
        { text: '2. 머지', done: false },
      ],
    },
  ])
  register(repo, spec, join(repo, 'wt2'), 'a', 'feat/pr2')
  assert.equal(items()[0].details.length, 2)
  board([
    {
      id: 'a',
      status: 'doing',
      branch: 'feat/pr1',
      stages: 'pr=1,merge=2',
      details: [
        { text: '1. PR', done: true },
        { text: '2. 머지', done: true },
      ],
    },
  ])
  register(repo, spec, join(repo, 'wt2'), 'a', 'feat/pr2')
  assert.equal(items()[0].details.length, 2)
})

test('sync 는 옛 자동 줄 삭제와 남은 일 줄 변경을 통째 저장 하나로 합친다', async () => {
  writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ finish: { board: 'chosen.json', task_pattern: '^\\[(PROJ-[0-9]+)\\]' } }))
  writeFileSync(join(repo, 'state.json'), JSON.stringify({ ...GITHUB_STATE, 'info:7': { title: '[PROJ-1] 작업', headRefName: 'feat/a' } }))
  board([{ id: 'a', status: 'doing', pr: '#7', stages: 'pr=1,merge=2', details: ['1. PR', '2. 머지', '자동: 옛 줄', '남은 일: 옛 줄'] }])
  const done = await cli('board/board-sync', ['--repo', repo, '--dry-run'])
  assert.equal(done.status, 0, done.stderr)
  // 잠금 안에서 읽은 줄로 다시 계산하므로 줄 지문(--if-rev)을 붙이지 않는다
  assert.equal(done.stdout.split('--if-rev').length - 1, 0)
  assert.doesNotMatch(done.stdout, /--detail 자동:|--detail 남은 일:/)
  assert.match(done.stdout, /a -> done\n  set a --detail 1. PR --detail 2. 머지 --auto merge:7\n/)
})

for (const mode of ['once', 'always', 'error'] as const) {
  test(`등록의 중간 과정 저장: ${mode} 경쟁과 일반 실패`, () => {
    board([{ id: 'a', status: 'doing', pr: '#7', details: ['1. 구현'] }])
    const spec = join(repo, 'spec.md')
    writeFileSync(spec, '# CI 고침\n중간 과정: PR #7\n')
    const race = raceWrites(mode)
    const run = () => register(repo, spec, join(repo, 'wt'), 'a', 'feat/x')
    try {
      if (mode === 'once') {
        run()
        assert.match(items()[0].details[0].text, /사용자가 고친 글/)
        assert.equal(items()[0].details[1].text, '중간 과정: CI 고침')
      } else assert.throws(run, mode === 'always' ? /줄이 바뀌어/ : /일반 쓰기 실패/)
    } finally {
      race.restore()
    }
    const kinds = race.calls.map((ops) => ops.map((op) => op.kind))
    assert.equal(kinds.filter((one) => one.includes('set')).length, mode === 'error' ? 1 : 2)
    assert.ok(kinds.some((one) => one.includes('worker-add')))
  })
}

// sync 는 보드 저장소의 트랜잭션으로 옮겨 이 경쟁을 board-sync-pr.spec.ts 의 사람 수정 사례가 본다.
// 쓰기 앞에서 글을 고치려고 raceWrites 를 켠다(첫 통째 저장만 고친다)
for (const command of ['release']) {
  test(`${command} 는 오래된 목록을 거절한 항목을 건너뛰고 다음 항목을 처리한다`, async () => {
    const row = (id: string) => ({ id, status: 'doing', pr: '#7', ...(command === 'release' ? { stages: 'release=1' } : {}), details: ['1. 구현 #7', '남은 일: 옛 줄'] })
    board([row('a'), row('b')])
    process.env.ORCH_OUTPUT = 'short'
    const race = raceWrites('once')
    let done
    try {
      done = await cli(`board/board-${command}`, ['--repo', repo, ...(command === 'release' ? ['--pr', '7'] : [])])
    } finally {
      race.restore()
    }
    assert.equal(done.status, 1, done.stderr)
    assert.match(done.stdout, /BOARD a stale/)
    assert.equal(items()[0].status, 'doing')
    assert.equal(typeof items()[0].details[0] === 'string' ? items()[0].details[0] : items()[0].details[0].text, '1. 사용자가 고친 글 0')
    assert.equal(items()[1].status, 'done')
    assert.match(done.stdout, new RegExp(`BOARD-${command.toUpperCase()} 1`))
  })
}

test('공유 보드 읽기는 목록과 객체의 옛 목표 상태를 진행 중으로 읽고, 줄은 보드 저장소처럼 글과 완료 값으로 읽고, 파일은 보존한다', () => {
  const old = { id: 'old', status: 'goal', progress: '1/2', details: ['1. 구현', '2. 리뷰'] }
  for (const rows of [[old], { old }]) {
    const source = JSON.stringify({ items: rows })
    writeFileSync(chosen, source)
    assert.deepEqual(readBoard(chosen), [
      {
        ...old,
        status: 'doing',
        details: [
          { text: '1. 구현', done: false },
          { text: '2. 리뷰', done: false },
        ],
      },
    ])
    assert.equal(readFileSync(chosen, 'utf8'), source)
  }
})
