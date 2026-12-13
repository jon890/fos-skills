// 보드 맞추기 테스트(board-sync*.spec.ts)가 함께 쓰는 준비 도구다. board-sync.ts 를 임시 보드, 가짜 gh, 저장소의 실제 extensions/work-board/bin/board.ts 로 돌린다. GitHub 에는 닿지 않는다.
//
// 가짜 gh 는 --repo 로 준 폴더의 state.json 에서 PR 번호의 상태를 읽는다. 없는 번호는 조회 실패다.
// 값이 문자열이면 그 상태이고 draft 는 아니다. `{state, isDraft}` 객체면 그 JSON 을 그대로 낸다.
// board-sync 는 보드 저장소(modules/work-board/store.ts)를 프로세스 안에서 불러 항목을 고친다.
// state.editOnce({ board, id, fields, firstLine })가 있으면 가짜 gh 가 첫 조회 때 한 번 보드를 고친다. 조회 중 사람이 고친 경우를 재현한다.
// 테스트가 늘어 한 파일이 1분을 넘자, 실행기가 묶음을 동시에 돌리도록 파일을 나누며 이 파일로 뺐다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { after, afterEach, before, beforeEach } from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeNodeBin } from './fixtures/merge-queue-fakes.ts'
import { scriptServer } from './fixtures/script-server.ts'

export const SCRIPT = fileURLToPath(new URL('../scripts/board/board-sync.ts', import.meta.url))
// 호출은 파일마다 하나 띄운 서버에서 돈다. 진입점 계약(인자 오류, 종료 코드, 출력)을 보는 테스트만 spawn 으로 실제 실행한다
const server = scriptServer(fileURLToPath(new URL('./fixtures/board-sync-run.ts', import.meta.url)))

// 배포 확인의 조회: \`pr view N --json mergeCommit\` 은 state['merge:N'], \`run list\` 는 state.runs 를 낸다.
// 마지막 PR 판정의 조회: \`pr view N --json title,headRefName\` 은 state['info:N'], 열린 PR 목록(\`--json number,title\`)은 state.open,
// \`--head B\` 목록은 state.list 에서 그 브랜치의 행만 낸다. 그 밖의 목록은 state.list 이고 state.listFails 면 목록 조회가 모두 실패한다
export const FAKE_GH = `const fs = require('node:fs')
const state = JSON.parse(fs.readFileSync('state.json', 'utf8'))
const args = process.argv.slice(2)
const say = (value) => fs.writeSync(1, (typeof value === 'string' ? value : JSON.stringify(value)) + '\\n')
// 잠금을 모르는 사람의 수정: 첫 조회 때 한 번 보드 항목의 칸을 바꾸고, 첫 줄 글을 바꾼다
const edit = state.editOnce
if (edit && !fs.existsSync('edited.flag')) {
  fs.writeFileSync('edited.flag', '')
  const board = JSON.parse(fs.readFileSync(edit.board, 'utf8'))
  const item = board.items.find((one) => one.id === edit.id)
  Object.assign(item, edit.fields || {})
  if (edit.firstLine) item.details[0] = typeof item.details[0] === 'string' ? edit.firstLine : { ...item.details[0], text: edit.firstLine }
  fs.writeFileSync(edit.board, JSON.stringify(board))
}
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
export const FAKE_ORCA = `const fs = require('node:fs')
const state = JSON.parse(fs.readFileSync('state.json', 'utf8'))
const args = process.argv.slice(2)
const say = (value) => fs.writeSync(1, JSON.stringify(value) + '\\n')
fs.appendFileSync('orca-calls.log', args.join(' ') + '\\n')
if (args.includes('worker-show')) {
  const id = args[args.indexOf('--dispatch') + 1]
  const status = (state.dispatches || {})[id]
  if (status === undefined) { say({ ok: false, error: { code: 'dispatch_not_found', message: 'Dispatch ' + id + ' was not found.' } }); process.exit(1) }
  say({ ok: true, result: { dispatch: { id, status } } })
} else process.exit(3)
`

export type Json = Record<string, unknown>
export type Result = { code: number | null; stdout: string; stderr: string }

let bindir: string
before(() => {
  bindir = realpathSync(mkdtempSync(join(tmpdir(), 'board-sync-bin-')))
  writeNodeBin(bindir, 'gh', FAKE_GH)
  writeNodeBin(bindir, 'orca', FAKE_ORCA)
})
after(() => rmSync(bindir, { recursive: true, force: true }))

export let tmp: string
export let board: string
export let states: Record<string, unknown>
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'board-sync-')))
  board = join(tmp, 'board.json')
  states = {}
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

export function run(args: string[], opts: { env?: Record<string, string>; spawn?: boolean } = {}): Result {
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
export function mergeCommit(pr: string, files: Record<string, string> = {}): string {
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
export function sync(items: Json[], extra: string[] = [], opts: { env?: Record<string, string>; spawn?: boolean } = {}): { code: number | null; board: Record<string, Json>; result: Result } {
  writeFileSync(join(tmp, 'state.json'), JSON.stringify(states))
  writeFileSync(board, JSON.stringify({ items }))
  const result = run(['--board', board, '--repo', tmp, ...extra], { env: opts.env, spawn: opts.spawn })
  return { code: result.code, board: load(), result }
}

export function load(): Record<string, Json> {
  const items = (JSON.parse(readFileSync(board, 'utf8')) as { items: Json[] }).items
  return Object.fromEntries(items.map((item) => [String(item.id), item]))
}

export const step = (text: string, done: boolean): Json => ({ text, done })

export const worker = (role: string, worktree: string, dispatch: string, extra = {}) => ({ role, worktree, dispatch, branch: 'feat/a', pr: null, at: '2026-01-01', status: 'working', endedAt: null, ...extra })

// 테스트가 가짜 gh 의 상태를 통째로 바꿀 때 쓴다. 다른 파일에서 불러온 let 에는 대입할 수 없다
export function setStates(value: Record<string, unknown>) {
  states = value
}
