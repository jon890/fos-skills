// orch request(request/orch-request.ts)를 임시 저장소 둘, 가짜 orca, 실제 보드 명령으로 본다. Orca 에는 닿지 않는다.
// 가짜 orca 는 FAKE_DIR/orca.json 의 runs(run-list), terminals(terminal list), repos(repo list)로 답하고, send 는 sends.jsonl 에 적는다.
// send_fails 면 send 가 실패한다. repo_list_fail 이면 repo list 가 실패한다.
// run_list_ok 가 있으면 run-list 는 그 횟수만 답하고 그 뒤로 실패한다(셈은 FAKE_DIR/run-list.count).

import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { noticeOutcome } from '../lib/coordinator/notice-transport.ts'
import { noticeSubject } from '../lib/coordinator/requests.ts'
import { render as renderKnowledge } from '../core/knowledge.ts'

const SCRIPT = fileURLToPath(new URL('./orch-request.ts', import.meta.url))
const CLI = fileURLToPath(new URL('../../bin/orch.ts', import.meta.url))
const SCRIPTS = fileURLToPath(new URL('..', import.meta.url))
const exec = promisify(execFile)

const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const st = JSON.parse(fs.readFileSync(process.env.FAKE_DIR + '/orca.json', 'utf8'))
const say = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
if (argv[1] === 'run-current') {
  // no_run 이면 Run 에 묶이지 않은 셸처럼 현재 Run 이 없다고 답한다
  if (st.no_run) { say({ ok: false, error: { code: 'run_not_found', message: 'no current run' } }); process.exitCode = 1 }
  else say({ ok: true, result: { run: { id: st.caller || 'rB' } } })
}
else if (argv[1] === 'run-list') {
  // run_list_ok 가 있으면 그 횟수만 답하고 그 뒤로는 실패한다. 쓰기 제한의 메인 조회는 통과시키고 답 대상 조회만 실패시킬 때 쓴다
  const count = fs.existsSync(process.env.FAKE_DIR + '/run-list.count') ? Number(fs.readFileSync(process.env.FAKE_DIR + '/run-list.count', 'utf8')) : 0
  if (st.run_list_ok !== undefined) fs.writeFileSync(process.env.FAKE_DIR + '/run-list.count', String(count + 1))
  if (st.run_list_ok !== undefined && count >= st.run_list_ok) { say({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }); process.exitCode = 1 }
  else say({ ok: true, result: { runs: st.runs || [] } })
}
else if (argv[0] === 'terminal' && argv[1] === 'list') say({ ok: true, result: { terminals: st.terminals || [] } })
else if (argv[1] === 'send') {
  if (st.send_fails) { say({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }); process.exitCode = 1 }
  else if (st.send_no_id) { fs.appendFileSync(process.env.FAKE_DIR + '/sends.jsonl', JSON.stringify(argv) + '\\n'); say({ ok: true, result: {} }) }
  else if (st.send_crash) { process.stderr.write('crash\\n'); process.exitCode = 1 }
  else {
    fs.appendFileSync(process.env.FAKE_DIR + '/sends.jsonl', JSON.stringify(argv) + '\\n')
    // 메인이 깨어나 곧바로 거절하는 경우를 흉내 낸다. 보낸 쪽이 첫 보드를 쓰는 사이에 답이 들어온다
    if (st.reject_on_request && argv.some((a) => a.startsWith('새 요청 · '))) {
      const { spawn } = require('node:child_process')
      spawn(process.execPath, ['--disable-warning=ExperimentalWarning', process.env.REQUEST_SCRIPT, 'reject', '--id', 'R1', '--reason', '이미 하는 일', '--repo', st.reject_on_request], { detached: true, stdio: ['ignore', fs.openSync(process.env.FAKE_DIR + '/reject.out', 'a'), fs.openSync(process.env.FAKE_DIR + '/reject.out', 'a')], env: process.env }).unref()
      // 메인의 답이 보낸 쪽의 첫 보드 쓰기보다 먼저 끝날 만큼 메시지 응답을 늦춘다
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)
    }
    say({ ok: true, result: { message: { id: 'msg_' + Date.now() } } })
  }
}
else if (argv[0] === 'repo' && argv[1] === 'list') {
  if (st.repo_list_fail) { say({ ok: false, error: { code: 'runtime_unavailable', message: 'offline' } }); process.exitCode = 1 }
  else say({ ok: true, result: { repos: st.repos || [] } })
} else { say({ ok: false, error: { code: 'unknown', message: argv.join(' ') } }); process.exitCode = 1 }
`

type Json = Record<string, any>
let tmp: string
let sender: string
let receiver: string
let env: NodeJS.ProcessEnv

function git(repo: string): void {
  mkdirSync(repo, { recursive: true })
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env }).status, 0)
  mkdirSync(join(repo, '.omc'), { recursive: true })
  writeFileSync(join(repo, '.omc/board.json'), JSON.stringify({ items: [] }))
}

function register(repo: string, run: string): void {
  const file = join(repo, '.orch/state/loop-runs', `${run}.json`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ run, specs_dir: null, registered_at: new Date().toISOString(), coordinator_terminal: null }))
}

function orca(state: Json): void {
  writeFileSync(join(tmp, 'orca.json'), JSON.stringify(state))
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'orch-request-')))
  writeFileSync(join(tmp, 'orca'), FAKE_ORCA, { mode: 0o755 })
  env = { ...process.env, REQUEST_SCRIPT: SCRIPT, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`, ORCA: join(tmp, 'orca'), FAKE_DIR: tmp, GIT_CEILING_DIRECTORIES: tmp }
  for (const key of ['ORCH_DIR', 'NODE_OPTIONS', 'ORCH_OUTPUT', 'ORCA_TERMINAL_HANDLE']) delete env[key]
  env.ORCH_SCRIPTS_DIR = SCRIPTS
  sender = join(tmp, 'sender')
  receiver = join(tmp, 'receiver')
  git(sender)
  git(receiver)
  register(receiver, 'rB')
  // rA 는 보낸 저장소의 코디네이터, rB 는 받는 저장소의 메인이다
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rB', coordinator_handle: 'tB' },
    ],
    terminals: [
      { handle: 'tA', agentIdentity: 'claude', connected: true },
      { handle: 'tB', agentIdentity: 'claude', connected: true },
    ],
  })
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function request(args: string[]): { code: number; lines: string[]; stderr: string } {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args], { env, encoding: 'utf8' })
  return { code: done.status ?? -1, lines: done.stdout.split('\n').filter(Boolean), stderr: done.stderr }
}

function sends(): string[][] {
  const file = join(tmp, 'sends.jsonl')
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
}

function board(repo: string): Json[] {
  return JSON.parse(readFileSync(join(repo, '.omc/board.json'), 'utf8')).items as Json[]
}

function record(repo: string, id: string): Json {
  return JSON.parse(readFileSync(join(repo, '.orch/state/requests', `${id}.json`), 'utf8'))
}

const send = (extra: string[] = []) => request(['send', '--to', receiver, '--title', '로그인 고침', '--body', '로그인 오류를 고쳐 달라', '--repo', sender, '--run', 'rA', ...extra])

function cli(args: string[]) {
  return spawnSync(process.execPath, [CLI, 'request', ...args], { env, cwd: sender, encoding: 'utf8' })
}

function machine(args: string[]) {
  const result = cli(args)
  assert.equal(result.stdout.trim().split('\n').filter(Boolean).length, 1, result.stderr)
  return { code: result.status, value: JSON.parse(result.stdout) as Json, stderr: result.stderr }
}

function sendArgs(extra: string[] = []) {
  const file = join(tmp, 'body.md')
  if (!existsSync(file)) writeFileSync(file, '로그인 오류를 고쳐 달라\n')
  return ['send', '--to', receiver, '--repo', sender, '--run', 'rA', '--tit', ' 로그인   고침 ', '--body-file', file, '--delivery-id', 'approved-1', '--json', ...extra]
}

const getArgs = (extra: string[] = []) => ['get', '--to', receiver, '--repo', sender, '--run', 'rA', '--json', ...extra]

const receiverArgs = () => ['receiver', '--to', `${receiver}/.`, '--repo', `${sender}/.`]

test('받는 메인 조회는 경로 끝의 점을 정규화하고 파일과 보드와 Orca 상태를 그대로 둔다', () => {
  const snapshot = () =>
    readdirSync(tmp, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const file = join(entry.parentPath, entry.name)
        return [file, entry.isFile() ? readFileSync(file) : null]
      })
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
  const before = snapshot()
  assert.deepEqual(machine([...receiverArgs(), '--json']), {
    code: 0,
    value: { state: 'main', run: 'rB', via: null },
    stderr: '',
  })
  const human = cli(receiverArgs())
  assert.equal(human.status, 0, human.stderr)
  assert.equal(human.stdout.trim(), 'REQUEST-MAIN rB')
  assert.deepEqual(snapshot(), before)
})

test('받는 메인이 없으면 메인 없음 상태를 돌려준다', () => {
  orca({})
  assert.deepEqual(machine([...receiverArgs(), '--json']), {
    code: 0,
    value: { state: 'none' },
    stderr: '',
  })
})

test('Orca 조회에 실패하면 메인을 확인할 수 없는 상태를 돌려준다', () => {
  orca({ run_list_ok: 0 })
  const result = machine([...receiverArgs(), '--json'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.value.state, 'unknown')
  assert.match(result.value.reason, /offline/)
  assert.deepEqual(sends(), [])
})

test('연동 전송은 송신 연결과 정규화한 내용이 같으면 현재 메인이 없어도 같은 요청을 돌려준다', () => {
  const first = machine(sendArgs())
  assert.equal(first.code, 0, first.stderr)
  assert.deepEqual(first.value, {
    id: 'R1',
    delivery_id: 'approved-1',
    state: 'sent',
    reason: null,
    response_version: first.value.response_version,
    changed: true,
    delivery_state: 'delivered',
    board: { to: 'req-receiver-1', from: 'req-receiver-1', pending: [] },
    result: null,
    scope_version: 1,
    scope_body: '로그인 오류를 고쳐 달라',
    scope_proposals: [],
  })
  assert.ok(first.value.response_version > 1)
  const alias = join(tmp, 'sender-alias')
  symlinkSync(sender, alias)
  orca({})
  writeFileSync(join(tmp, 'body.md'), '  로그인 오류를 고쳐 달라\r\n')
  assert.deepEqual(machine(sendArgs(['--repo', alias])).value, first.value)
  const found = machine(getArgs(['--delivery-id', 'approved-1']))
  assert.deepEqual(found.value, first.value)
  assert.deepEqual(machine(getArgs(['--id', 'R1', '--after-version', String(found.value.response_version)])).value, { id: 'R1', response_version: found.value.response_version, changed: false })
  const future = machine(getArgs(['--id', 'R1', '--after-version', String(found.value.response_version + 1)]))
  assert.equal(future.code, 3)
  assert.equal(future.value.code, 'REQUEST-VERSION-MISMATCH')
  const wrongRun = machine(getArgs(['--id', 'R1', '--run', 'other']))
  assert.equal(wrongRun.code, 3)
  assert.equal(wrongRun.value.code, 'REQUEST-UNKNOWN')
  const wrongRepo = machine(getArgs(['--delivery-id', 'approved-1', '--repo', receiver]))
  assert.equal(wrongRepo.code, 3)
  assert.equal(wrongRepo.value.code, 'REQUEST-UNKNOWN')
  writeFileSync(join(tmp, 'body.md'), '다른 본문')
  const clash = machine(sendArgs())
  assert.equal(clash.code, 3)
  assert.equal(clash.value.code, 'REQUEST-DELIVERY-CONFLICT')
  assert.equal(clash.value.id, 'R1')
  assert.equal(sends().length, 1)
  assert.equal(board(receiver).length, 1)
  assert.equal(existsSync(join(receiver, '.orch/state/requests/R2.json')), false)
})

test('동시에 같은 전송을 요청하면 번호, 알림, 보드 항목이 한 번만 생긴다', async () => {
  const args = sendArgs()
  const done = await Promise.all(Array.from({ length: 4 }, () => exec(process.execPath, [CLI, 'request', ...args], { env, cwd: sender })))
  assert.deepEqual(
    done.map((row) => JSON.parse(row.stdout).id),
    ['R1', 'R1', 'R1', 'R1'],
  )
  assert.equal(sends().length, 1)
  assert.equal(board(receiver).length, 1)
  assert.equal(board(sender).length, 1)
  assert.equal(existsSync(join(receiver, '.orch/state/requests/R2.json')), false)
})

test('알림 실패는 번호를 반환하고 보드 실패는 성공 응답의 pending 에 남긴다', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }], send_fails: true })
  rmSync(join(receiver, '.omc/board.json'))
  const result = machine(sendArgs())
  assert.equal(result.code, 1)
  assert.equal(result.value.code, 'REQUEST-SEND-FAIL')
  assert.equal(result.value.id, 'R1')
  assert.doesNotMatch(result.stderr + result.value.reason, /로그인 오류를 고쳐 달라/)
  const found = machine(getArgs(['--id', 'R1']))
  assert.equal(found.value.delivery_state, 'pending')
  assert.deepEqual(found.value.board.pending, ['to'])
  assert.match(result.stderr, /BOARD-SKIP/)
  assert.equal(machine(sendArgs()).value.id, 'R1')
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }] })
  const next = machine(sendArgs(['--delivery-id', 'approved-2']))
  assert.equal(next.code, 0)
  assert.equal(next.value.delivery_state, 'delivered')
  assert.deepEqual(next.value.board.pending, ['to'])
})

test('없는 메인, 메인 조회 실패, 잘못된 인자와 손상된 기록을 구분한다', () => {
  orca({})
  const absent = machine(sendArgs())
  assert.equal(absent.code, 3)
  assert.equal(absent.value.code, 'REQUEST-NO-MAIN')
  assert.equal(existsSync(join(receiver, '.orch/state/requests/seq.json')), false)
  orca({ runs: 3 })
  const broken = machine(sendArgs())
  assert.equal(broken.code, 1)
  assert.equal(broken.value.code, 'REQUEST-MAIN-UNKNOWN')
  const noRun = machine(sendArgs().filter((arg, i, args) => arg !== '--run' && args[i - 1] !== '--run'))
  assert.equal(noRun.code, 2)
  assert.equal(noRun.value.code, 'REQUEST-USAGE')
  assert.equal(machine(getArgs(['--id', 'R1', '--delivery-id', 'x'])).code, 2)
  assert.equal(machine(getArgs(['--id', 'R1', '--after-version', '-1'])).code, 2)
  const unknown = machine(getArgs(['--id', 'R1']))
  assert.equal(unknown.code, 3)
  assert.equal(unknown.value.code, 'REQUEST-UNKNOWN')
  const missingRepo = machine(getArgs(['--id', 'R1', '--to', join(tmp, 'missing')]))
  assert.equal(missingRepo.code, 2)
  assert.equal(missingRepo.value.code, 'REQUEST-USAGE')
  assert.match(missingRepo.value.reason, /이름 missing 의 후보가 없다/)
  writeFileSync(join(receiver, '.orch/state/requests/R1.json'), '{"id": "R1"}')
  assert.equal(machine(getArgs(['--id', 'R1'])).value.code, 'REQUEST-IO-FAIL')
  assert.equal(machine(getArgs(['--delivery-id', 'x'])).code, 1)
  assert.equal(machine(sendArgs()).value.code, 'REQUEST-IO-FAIL')
  assert.equal(existsSync(join(receiver, '.orch/state/requests/seq.json')), false)
})

test('받는 메인은 본문을 읽고 옛 파일은 전송 완료와 최초 버전으로 읽는다', () => {
  const legacy = cli(['send', '--to', receiver, '--repo', sender, '--run', 'rA', '--tit', '기존 요청', '--body', '--json'])
  assert.equal(legacy.status, 0, legacy.stderr)
  assert.equal(legacy.stdout.trim(), `REQUEST-SENT R1 repo=${receiver} main=rB 요청 1 「기존 요청」`)
  const old = record(receiver, 'R1')
  delete old.response_version
  delete old.board.pending
  old.state = 'done'
  writeFileSync(join(receiver, '.orch/state/requests/R1.json'), JSON.stringify(old))
  const from = machine(getArgs(['--id', 'R1']))
  assert.equal(from.value.delivery_id, null)
  assert.equal(from.value.delivery_state, 'delivered')
  assert.equal(from.value.response_version, 1)
  assert.deepEqual(from.value.board.pending, [])
  assert.equal(from.value.body, undefined)
  assert.equal(from.value.result, null)
  assert.equal(from.value.scope_version, 1)
  assert.equal(from.value.scope_body, '--json')
  const receiverArgs = ['get', '--repo', receiver, '--id', 'R1', '--json']
  assert.equal(machine(receiverArgs).value.body, '--json')
  orca({ caller: 'rA', runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }] })
  assert.equal(machine(receiverArgs).value.code, 'NOT-MAIN')
})

test('같은 보류 답의 재시도는 응답 버전과 알림을 그대로 둔다', () => {
  assert.equal(machine(sendArgs()).code, 0)
  const answer = ['hold', '--id', 'R1', '--repo', receiver, '--reason', '검토 중']
  assert.equal(request(answer).code, 0)
  const before = machine(getArgs(['--id', 'R1'])).value
  assert.equal(before.state, 'held')
  assert.equal(before.reason, '검토 중')
  assert.equal(request(answer).code, 0)
  const same = machine(getArgs(['--id', 'R1', '--after-version', String(before.response_version)])).value
  assert.equal(same.changed, false)
  assert.equal(sends().length, 2)
})

test('같은 요청의 범위 제안은 수락과 적용 뒤에만 완료할 수 있다', () => {
  assert.equal(machine(sendArgs()).code, 0)
  const body = join(tmp, 'scope.md')
  writeFileSync(body, '모바일 로그인도 고친다\n')
  const proposal = (id: string, version = '1') => [
    'propose-scope',
    'R1',
    '--to',
    receiver,
    '--repo',
    sender,
    '--run',
    'rA',
    '--proposal-id',
    id,
    '--scope-version',
    version,
    '--body-file',
    body,
    '--json',
  ]
  const answer = (id: string, decision: string) => ['answer-scope', 'R1', '--repo', receiver, '--proposal-id', id, '--decision', decision, '--reason', '검토 결과', '--json']
  assert.equal(machine([...proposal('wrong'), '--run', 'other']).value.code, 'REQUEST-UNKNOWN')
  const first = machine(proposal('a')).value
  assert.equal(first.scope_body, '로그인 오류를 고쳐 달라')
  assert.equal(first.scope_proposals[0].decision, 'pending')
  assert.deepEqual(machine(proposal('a')).value, first)
  writeFileSync(body, '다른 내용')
  assert.equal(machine(proposal('a')).value.code, 'REQUEST-SCOPE-CONFLICT')
  assert.equal(machine(proposal('b')).code, 0)
  assert.equal(machine(proposal('c')).code, 0)
  assert.equal(machine(answer('c', 'reject')).value.scope_version, 1)
  const accepted = machine(answer('a', 'accept')).value
  assert.equal(accepted.scope_body, '모바일 로그인도 고친다')
  assert.equal(accepted.scope_version, 2)
  assert.deepEqual(
    accepted.scope_proposals.map((p: Json) => p.decision),
    ['accepted', 'rejected', 'rejected'],
  )
  assert.deepEqual(machine(answer('a', 'accept')).value, accepted)
  assert.equal(machine(answer('a', 'reject')).value.code, 'REQUEST-SCOPE-CONFLICT')
  assert.equal(machine(proposal('stale')).value.code, 'REQUEST-SCOPE-VERSION-MISMATCH')
  const file = join(tmp, 'result.json')
  const result = { merged_prs: [], deployment: 'not_required', summary: '설정 위치를 확인했다' }
  writeFileSync(file, JSON.stringify(result))
  const done = (version: string) => ['done', 'R1', '--repo', receiver, '--scope-version', version, '--result-file', file, '--no-knowledge', '점검했다', '--json']
  assert.equal(machine(done('1')).value.code, 'REQUEST-SCOPE-VERSION-MISMATCH')
  assert.equal(machine(done('2')).value.code, 'REQUEST-SCOPE-NOT-APPLIED')
  assert.equal(board(receiver)[0].status, 'wait')
  const apply = ['mark-scope-applied', 'R1', '--repo', receiver, '--scope-version', '2']
  const applied = machine(apply).value
  assert.deepEqual(machine(apply).value, applied)
  assert.equal(machine(proposal('pending', '2')).code, 0)
  const finished = machine(done('2')).value
  assert.equal(finished.state, 'done')
  assert.deepEqual(finished.result, { ...result, summary: `${result.summary}\n\n지식 후보:\n- 지식 후보 없음: 점검했다` })
  assert.equal(finished.scope_proposals.at(-1).decision, 'rejected')
  assert.equal(machine(proposal('closed', '2')).value.code, 'REQUEST-CLOSED')
})

test('배포가 미확인인 연동 요청은 성공 대신 결과와 실패 이유를 남길 수 있다', () => {
  assert.equal(machine(sendArgs()).code, 0)
  const file = join(tmp, 'result.json')
  const result = { merged_prs: [], deployment: 'unknown', summary: '배포를 확인하지 못했다' }
  writeFileSync(file, JSON.stringify(result))
  const args = ['R1', '--repo', receiver, '--scope-version', '1', '--result-file', file, '--no-knowledge', '점검했다', '--json']
  assert.equal(machine(['done', ...args]).value.code, 'REQUEST-RESULT-UNCONFIRMED')
  const failed = machine(['fail', ...args, '--reason', '배포 실패']).value
  assert.equal(failed.state, 'failed')
  assert.equal(failed.reason, '배포 실패')
  assert.deepEqual(failed.result, { ...result, summary: `${result.summary}\n\n지식 후보:\n- 지식 후보 없음: 점검했다` })
})

test('연동 요청의 done 에서 범위 버전을 빼면 버전 불일치가 아니라 사용 오류(종료 코드 2)로 알리고 요청은 그대로 둔다', () => {
  assert.equal(machine(sendArgs()).code, 0)
  const file = join(tmp, 'result.json')
  writeFileSync(file, JSON.stringify({ merged_prs: [], deployment: 'not_required', summary: '설정 위치를 확인했다' }))
  const missing = machine(['done', 'R1', '--repo', receiver, '--result-file', file, '--json'])
  assert.equal(missing.code, 2)
  assert.equal(missing.value.code, 'REQUEST-USAGE')
  assert.equal(missing.value.id, 'R1')
  assert.match(missing.value.reason, /--scope-version/)
  const text = request(['done', '--id', 'R1', '--repo', receiver, '--result-file', file])
  assert.equal(text.code, 2, text.lines.join('\n') + text.stderr)
  assert.match(text.stderr, /--scope-version/)
  assert.equal(machine(getArgs(['--id', 'R1'])).value.state, 'sent')
})

test('Run 없는 세션도 요청을 보내고, 답 알림 대신 받는 저장소 요청 목록에서 확인하라고 알린다', () => {
  const r = request(['send', '--to', receiver, '--title', '로그인 고침', '--body', '본문', '--repo', sender])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${receiver} main=rB 요청 1 「로그인 고침」`)
  assert.ok(r.lines[1].includes('Run 이 없어 답 알림은 오지 않는다'), r.lines.join('\n'))
  assert.ok(r.lines[1].includes(`request list --repo ${receiver}`), r.lines.join('\n'))
  assert.ok(r.lines[1].includes('request get'), r.lines.join('\n'))
  assert.equal(record(receiver, 'R1').from.run, null)
  const notice = sends().find((argv) => argv.some((a) => a.startsWith('새 요청 · ')))
  assert.ok(
    notice?.some((a) => a.includes('Run 없는 세션')),
    JSON.stringify(notice),
  )
  assert.match(JSON.stringify(board(receiver)[0]), /Run 없는 세션/)
})

test('Run 없는 세션이 보낸 요청에 메인이 답하면 알림은 보내지 않고 상태만 바꾼다', () => {
  request(['send', '--to', receiver, '--title', '로그인 고침', '--body', '본문', '--repo', sender])
  const before = sends().length
  const r = request(['accept', '--id', 'R1', '--repo', receiver])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.ok(r.lines[0].startsWith('REQUEST-NOTIFY-SKIP R1 '), r.lines.join('\n'))
  assert.ok(r.lines[0].includes('request get'), r.lines.join('\n'))
  assert.equal(r.lines[1], 'REQUEST-ACCEPTED R1 to=- 요청 1 「로그인 고침」')
  assert.equal(sends().length, before)
  assert.equal(record(receiver, 'R1').state, 'accepted')
  assert.equal(request(['list', '--repo', receiver]).lines[0], 'REQUEST R1 accepted from=sender 요청 1 「로그인 고침」')
})

test('orch request send 는 Run 에 묶이지 않은 셸에서도 --run 없이 보낸다', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude', connected: true }], no_run: true })
  const r = cli(['send', '--to', receiver, '--title', '로그인 고침', '--body', '본문'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /REQUEST-SENT R1 /)
  assert.equal(record(receiver, 'R1').from.run, null)
})

test('Run 없는 송신자는 안내된 request get 으로 받는 저장소의 답과 이유를 읽는다', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude', connected: true }], no_run: true })
  assert.equal(cli(['send', '--to', receiver, '--title', '로그인 고침', '--body', '본문']).status, 0)
  assert.equal(request(['reject', '--id', 'R1', '--reason', '이미 하는 일', '--repo', receiver]).code, 0)
  const got = machine(['get', '--repo', receiver, '--id', 'R1', '--json'])
  assert.equal(got.code, 0, got.stderr)
  assert.equal(got.value.state, 'rejected')
  assert.equal(got.value.reason, '이미 하는 일')
})

test('다른 저장소의 메인에게 요청 번호를 붙여 보내고 양쪽 보드에 항목을 만든다', () => {
  const r = send()
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.deepEqual(r.lines, [`REQUEST-SENT R1 repo=${receiver} main=rB 요청 1 「로그인 고침」`])
  const saved = record(receiver, 'R1')
  assert.equal(saved.state, 'sent')
  assert.deepEqual(saved.from, { repo: sender, run: 'rA', terminal: null })
  const sent = sends()
  assert.equal(sent.length, 1)
  assert.equal(sent[0][sent[0].indexOf('--to') + 1], 'run:rB')
  assert.match(sent[0][sent[0].indexOf('--body') + 1], /로그인 오류를 고쳐 달라/)
  assert.match(JSON.parse(sent[0][sent[0].indexOf('--payload') + 1]).source, /^orch-request$/)
  const mine = board(receiver)
  assert.deepEqual(
    mine.map((item) => [item.id, item.status]),
    [['req-receiver-1', 'wait']],
  )
  assert.equal(mine[0].title, '로그인 고침')
  assert.equal(mine[0]['request-from'], 'sender')
  assert.equal(mine[0].stages, undefined)
  assert.ok(!mine[0].details.some((line: { text: string }) => /^\d+\./.test(line.text)))
  const theirs = board(sender)
  assert.deepEqual(
    theirs.map((item) => [item.id, item.status]),
    [['req-receiver-1', 'wait']],
  )
  assert.equal(theirs[0].title, '로그인 고침')
  assert.equal(theirs[0]['request-to'], 'receiver')
  assert.equal(theirs[0].stages, undefined)
  // 알림 제목은 보낸 곳과 「요청 n」 을 낱말로 보인다. payload 칸 이름은 그대로다
  const payload = JSON.parse(sent[0][sent[0].indexOf('--payload') + 1])
  assert.equal(payload.request, 'R1')
  assert.match(sent[0].join(' '), /새 요청 · sender 가 보냄 · 「로그인 고침」 \(요청 1\)/)
  assert.match(sent[0][sent[0].indexOf('--body') + 1], / request accept 1 --repo /)
  // 번호는 받는 저장소마다 이어진다
  assert.deepEqual(send().lines, [`REQUEST-SENT R2 repo=${receiver} main=rB 요청 2 「로그인 고침」`])
})

test('알림 전용 요청(--notice)은 받는 메인에게 메시지만 보내고 번호, 기록, 양쪽 보드 항목을 만들지 않는다', () => {
  const r = send(['--notice'])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.deepEqual(r.lines, [`REQUEST-NOTICE-SENT repo=${receiver} main=rB 「로그인 고침」`])
  const sent = sends()
  assert.equal(sent.length, 1)
  assert.equal(sent[0][sent[0].indexOf('--to') + 1], 'run:rB')
  assert.equal(sent[0][sent[0].indexOf('--subject') + 1], '알림 · sender 가 보냄 · 「로그인 고침」')
  assert.match(sent[0][sent[0].indexOf('--body') + 1], /로그인 오류를 고쳐 달라\n\n답하지 않아도 되는 알림이다/)
  const payload = JSON.parse(sent[0][sent[0].indexOf('--payload') + 1])
  assert.equal(payload.kind, 'REQUEST-NOTICE')
  assert.equal(payload.request, undefined)
  assert.equal(existsSync(join(receiver, '.orch/state/requests')), false)
  assert.deepEqual(board(receiver), [])
  assert.deepEqual(board(sender), [])
  // 알림은 번호를 쓰지 않으므로 다음 요청이 R1 을 받는다
  assert.deepEqual(send().lines, [`REQUEST-SENT R1 repo=${receiver} main=rB 요청 1 「로그인 고침」`])
})

test('알림 전용 요청이 거절되면 기록 없이 REQUEST-SEND-FAIL 과 1 로 끝나고, 답 명령과 연동 전송에는 --notice 를 받지 않는다', () => {
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rB', coordinator_handle: 'tB' },
    ],
    terminals: [{ handle: 'tB', agentIdentity: 'claude' }],
    send_fails: true,
  })
  const failed = send(['--notice'])
  assert.equal(failed.code, 1)
  assert.match(failed.lines[0], /^REQUEST-SEND-FAIL /)
  assert.equal(existsSync(join(receiver, '.orch/state/requests')), false)
  assert.deepEqual(board(sender), [])
  const answer = request(['accept', '--id', '1', '--repo', receiver, '--notice'])
  assert.equal(answer.code, 2)
  assert.match(answer.stderr, /--notice 는 연동\(--json\)이 아닌 send 에만 준다/)
  const linked = machine([...sendArgs(), '--notice'])
  assert.equal(linked.code, 2)
  assert.equal(linked.value.code, 'REQUEST-USAGE')
})

test('메인이 곧바로 거절해도 보낸 쪽의 첫 보드 쓰기가 그 답을 덮지 않는다', async () => {
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rB', coordinator_handle: 'tB' },
    ],
    terminals: [
      { handle: 'tA', agentIdentity: 'claude' },
      { handle: 'tB', agentIdentity: 'claude' },
    ],
    reject_on_request: receiver,
  })
  const r = send()
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  const deadline = Date.now() + 30_000
  // 거절은 기록을 쓴 뒤 보드를 고친다. 양쪽 보드가 바뀔 때까지 기다린다
  while ((board(sender)[0]?.status !== 'done' || board(receiver)[0]?.status !== 'done') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(record(receiver, 'R1').state, 'rejected')
  for (const repo of [receiver, sender]) {
    const item = board(repo)[0]
    assert.equal(item.status, 'done', JSON.stringify(item))
    assert.ok(
      item.details.some((d: unknown) => /요청 거절: 이미 하는 일/.test(typeof d === 'string' ? d : (d as Json).text)),
      JSON.stringify(item),
    )
  }
})

test('같은 저장소 안의 요청은 보드 항목 하나만 만든다', () => {
  register(sender, 'rS')
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rS', coordinator_handle: 'tS' },
    ],
    terminals: [
      { handle: 'tA', agentIdentity: 'claude' },
      { handle: 'tS', agentIdentity: 'codex' },
    ],
  })
  const r = request(['send', '--to', sender, '--title', '정리', '--body', '본문', '--repo', sender, '--run', 'rA'])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.deepEqual(
    board(sender).map((item) => item.id),
    ['req-sender-1'],
  )
  assert.equal(record(sender, 'R1').board.from, null)
  assert.equal(board(sender)[0].title, '정리')
  assert.equal(board(sender)[0]['request-from'], undefined)
})

test('보드를 함께 쓰는 두 저장소의 R1 은 각각 남고 같은 보드에는 이력을 한 번만 쓴다', () => {
  const file = join(sender, '.omc/board.json')
  const alias = join(tmp, 'shared.json')
  symlinkSync(file, alias)
  writeFileSync(join(receiver, '.orch/config.json'), JSON.stringify({ finish: { board: alias } }))
  register(sender, 'rA')
  assert.deepEqual(send().lines, [`REQUEST-SENT R1 repo=${receiver} main=rB 요청 1 「로그인 고침」`])
  const back = request(['send', '--to', sender, '--title', '다른 요청', '--body', '본문', '--repo', receiver, '--run', 'rB'])
  assert.deepEqual(back.lines, [`REQUEST-SENT R1 repo=${sender} main=rA 요청 1 「다른 요청」`])
  assert.deepEqual(
    board(sender).map((item) => item.id),
    ['req-receiver-1', 'req-sender-1'],
  )
  assert.equal(record(receiver, 'R1').board.from, null)
  assert.equal(record(sender, 'R1').board.from, null)
  assert.equal(request(['done', '--id', 'R1', '--repo', receiver, '--run', 'rB', '--no-knowledge', '점검했다']).code, 0)
  const [closed, open] = board(sender)
  assert.equal(closed.status, 'done')
  assert.equal(open.status, 'wait')
  assert.equal(closed.details.filter((d: Json) => d.text.includes('요청 완료')).length, 1)
})

test('같은 id 가 있으면 새 요청과 다음 답의 보드 쓰기가 모두 실패로 표시된다', () => {
  const file = join(receiver, '.omc/board.json')
  const existing = { items: [{ id: 'req-receiver-1', status: 'wait', title: '기존 항목' }] }
  writeFileSync(file, JSON.stringify(existing))
  const sent = send()
  assert.ok(
    sent.lines.some((line) => line.startsWith(`BOARD-FAIL ${receiver} req-receiver-1`)),
    sent.lines.join('\n'),
  )
  assert.deepEqual(board(receiver), existing.items)
  assert.deepEqual(record(receiver, 'R1').board.pending, ['to'])
  const answered = request(['done', '--id', 'R1', '--repo', receiver, '--run', 'rB', '--no-knowledge', '점검했다'])
  assert.ok(
    answered.lines.some((line) => line.startsWith(`BOARD-FAIL ${receiver} req-receiver-1`)),
    answered.lines.join('\n'),
  )
  assert.deepEqual(board(receiver), existing.items)
  assert.equal(board(sender)[0].status, 'done')
})

test('보드가 뒤늦게 생기면 다음 답에서 요청 항목을 끝 상태로 만든다', () => {
  const file = join(receiver, '.omc/board.json')
  rmSync(file)
  assert.ok(send().lines.some((line) => line.startsWith('BOARD-SKIP ')))
  writeFileSync(file, '{"items":[]}')
  assert.deepEqual(request(['done', '--id', 'R1', '--repo', receiver, '--run', 'rB', '--no-knowledge', '점검했다']).lines, ['REQUEST-DONE R1 to=rA 요청 1 「로그인 고침」'])
  assert.equal(board(receiver)[0].status, 'done')
  assert.deepEqual(record(receiver, 'R1').board.pending, [])
})

test('옛 요청은 기록에 있는 req-<n> 항목으로 답한다', () => {
  assert.equal(send().code, 0)
  const file = join(receiver, '.orch/state/requests/R1.json')
  const old = record(receiver, 'R1')
  old.board = { to: 'req-1', from: 'req-receiver-1' }
  writeFileSync(file, JSON.stringify(old))
  writeFileSync(join(receiver, '.omc/board.json'), JSON.stringify({ items: [{ ...board(receiver)[0], id: 'req-1' }] }))
  assert.deepEqual(request(['done', '--id', 'R1', '--repo', receiver, '--no-knowledge', '점검했다']).lines, ['REQUEST-DONE R1 to=rA 요청 1 「로그인 고침」'])
  assert.deepEqual(
    board(receiver).map((item) => [item.id, item.status]),
    [['req-1', 'done']],
  )
})

test('맡는 메인이 없으면 직접 띄우기 안내가 없음', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', connected: true }] })
  const r = send()
  assert.equal(r.code, 3)
  assert.equal(r.lines[0], `REQUEST-NO-MAIN ${receiver}`)
  assert.ok(!r.lines.some((line) => /worker launch/.test(line)), r.lines.join('\n'))
  assert.match(r.lines.slice(1).join('\n'), /메인 세션을 열거나/)
  assert.match(r.lines.slice(1).join('\n'), /pipeline\.main_repos/)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(receiver, '.orch/state/requests/R1.json')), false)
})

test('맡은 메인이 연동 요청의 범위 변경에 답함', () => {
  rmSync(join(receiver, '.orch/state/loop-runs'), { recursive: true, force: true })
  const hub = join(tmp, 'hub')
  git(hub)
  register(hub, 'rH')
  writeFileSync(join(hub, '.orch/config.json'), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  const runs = {
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rH', coordinator_handle: 'tH' },
    ],
    terminals: [
      { handle: 'tA', agentIdentity: 'claude', connected: true },
      { handle: 'tH', agentIdentity: 'claude', connected: true },
    ],
    repos: [{ path: hub }],
  }
  orca({ ...runs, caller: 'rA' })
  assert.equal(machine(sendArgs()).code, 0)
  const body = join(tmp, 'scope.md')
  writeFileSync(body, '모바일 로그인도 고친다\n')
  assert.equal(machine(['propose-scope', 'R1', '--to', receiver, '--repo', sender, '--run', 'rA', '--proposal-id', 'a', '--scope-version', '1', '--body-file', body, '--json']).code, 0)
  const answer = ['answer-scope', 'R1', '--repo', receiver, '--proposal-id', 'a', '--decision', 'accept', '--reason', '검토 결과', '--json']
  // 맡지 않은 Run 은 답하지 못한다
  orca({ ...runs, caller: 'rA' })
  assert.equal(machine(answer).value.code, 'NOT-MAIN')
  orca({ ...runs, caller: 'rH' })
  const accepted = machine(answer)
  assert.equal(accepted.code, 0, JSON.stringify(accepted.value))
  assert.equal(accepted.value.scope_version, 2)
  assert.equal(machine(['mark-scope-applied', 'R1', '--repo', receiver, '--scope-version', '2', '--json']).code, 0)
})

test('두 메인이 같은 저장소를 맡으면 요청을 받은 메인이 범위 변경에 답함', () => {
  // 보낸 저장소의 메인 rA 와 hub 의 메인 rH 가 둘 다 받는 저장소를 맡는다. Orca 목록에서는 hub 가 먼저다
  rmSync(join(receiver, '.orch/state/loop-runs'), { recursive: true, force: true })
  const hub = join(tmp, 'hub')
  git(hub)
  register(hub, 'rH')
  register(sender, 'rA')
  for (const repo of [hub, sender]) writeFileSync(join(repo, '.orch/config.json'), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  const runs = {
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rH', coordinator_handle: 'tH' },
    ],
    terminals: [
      { handle: 'tA', agentIdentity: 'claude', connected: true },
      { handle: 'tH', agentIdentity: 'claude', connected: true },
    ],
    repos: [{ path: hub }, { path: sender }],
  }
  orca({ ...runs, caller: 'rX' })
  const sent = machine(['send', '--to', receiver, '--repo', sender, '--run', 'rX', '--title', '로그인 고침', '--body', '본문', '--delivery-id', 'approved-1', '--json'])
  assert.equal(sent.code, 0, JSON.stringify(sent.value))
  assert.equal(record(receiver, 'R1').to_run, 'rA')
  const body = join(tmp, 'scope.md')
  writeFileSync(body, '모바일 로그인도 고친다\n')
  assert.equal(machine(['propose-scope', 'R1', '--to', receiver, '--repo', sender, '--run', 'rX', '--proposal-id', 'a', '--scope-version', '1', '--body-file', body, '--json']).code, 0)
  const answer = ['answer-scope', 'R1', '--repo', receiver, '--proposal-id', 'a', '--decision', 'accept', '--reason', '검토 결과', '--json']
  // 받지 않은 메인 rH 는 받은 메인이 살아 있는 동안 답하지 못한다
  orca({ ...runs, caller: 'rH' })
  assert.equal(machine(answer).value.code, 'NOT-MAIN')
  orca({ ...runs, caller: 'rA' })
  const accepted = machine(answer)
  assert.equal(accepted.code, 0, JSON.stringify(accepted.value))
  assert.equal(machine(['mark-scope-applied', 'R1', '--repo', receiver, '--scope-version', '2', '--json']).code, 0)
})

test('맡는 저장소 목록에 있으면 조회와 전송이 같은 위임 메인을 고른다', () => {
  // 받는 저장소에는 메인이 없고, 묶음 저장소(hub)의 메인 rH 가 설정으로 받는 저장소를 맡는다
  rmSync(join(receiver, '.orch/state/loop-runs'), { recursive: true, force: true })
  const hub = join(tmp, 'hub')
  git(hub)
  register(hub, 'rH')
  mkdirSync(join(hub, '.orch'), { recursive: true })
  writeFileSync(join(hub, '.orch/config.json'), JSON.stringify({ pipeline: { main_repos: ['../receiver'] } }))
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rH', coordinator_handle: 'tH' },
    ],
    terminals: [
      { handle: 'tA', agentIdentity: 'claude', connected: true },
      { handle: 'tH', agentIdentity: 'claude', connected: true },
    ],
    repos: [{ path: hub }],
  })
  assert.deepEqual(machine([...receiverArgs(), '--json']), {
    code: 0,
    value: { state: 'main', run: 'rH', via: hub },
    stderr: '',
  })
  const r = send()
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${receiver} main=rH via=${hub} 요청 1 「로그인 고침」`)
  assert.equal(record(receiver, 'R1').to_run, 'rH')
  assert.equal(sends().at(-1)![sends().at(-1)!.indexOf('--to') + 1], 'run:rH')
  // 보낸 저장소의 설정으로 맡아도 같다
  rmSync(join(hub, '.orch/config.json'))
  register(sender, 'rA')
  writeFileSync(join(sender, '.orch/config.json'), JSON.stringify({ pipeline: { main_repos: [receiver] } }))
  orca({ runs: [{ id: 'rA', coordinator_handle: 'tA' }], terminals: [{ handle: 'tA', agentIdentity: 'claude', connected: true }], caller: 'rX' })
  const own = request(['send', '--to', receiver, '--title', '다른 요청', '--body', '본문', '--repo', sender, '--run', 'rX'])
  assert.equal(own.lines[0], `REQUEST-SENT R2 repo=${receiver} main=rA via=${sender} 요청 2 「다른 요청」`)
})

test('메인을 판정하지 못하면 보내지 않는다', () => {
  writeFileSync(join(tmp, 'orca.json'), '{"runs": 3}')
  const r = send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-MAIN-UNKNOWN /)
})

test('보내기가 실패하면 기록을 지우고 번호는 다시 쓰지 않는다', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }], send_fails: true })
  const r = send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(existsSync(join(receiver, '.orch/state/requests/R1.json')), false)
  assert.deepEqual(board(receiver), [])
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }] })
  assert.deepEqual(send().lines, [`REQUEST-SENT R2 repo=${receiver} main=rB 요청 2 「로그인 고침」`])
  assert.equal(record(receiver, 'R2').delivery_state, undefined)
})

test('영수증에 메시지 id 가 없으면 기록을 남기고 전달 미확인으로 알린다', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }], send_no_id: true })
  const r = send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-UNCONFIRMED R1 /)
  assert.equal(record(receiver, 'R1').delivery_state, 'pending')
  assert.equal(record(receiver, 'R1').state, 'sent')
  assert.deepEqual(board(receiver), [])
  assert.deepEqual(board(sender), [])
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }] })
  assert.deepEqual(send().lines, [`REQUEST-SENT R2 repo=${receiver} main=rB 요청 2 「로그인 고침」`])
  assert.equal(record(receiver, 'R1').delivery_state, 'pending')
  assert.equal(record(receiver, 'R2').delivery_state, undefined)
})

test('알림 프로세스가 거절 없이 죽으면 기록을 지우지 않고 전달 미확인으로 남긴다', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }], send_crash: true })
  const r = send()
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-UNCONFIRMED R1 /)
  assert.equal(record(receiver, 'R1').delivery_state, 'pending')
  assert.deepEqual(board(receiver), [])
})

test('연동 전송도 영수증 id 가 없으면 기록을 남기고 전달 미확인으로 알린다', () => {
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }], send_no_id: true })
  const result = machine(sendArgs())
  assert.equal(result.code, 1)
  assert.equal(result.value.code, 'REQUEST-SEND-UNCONFIRMED')
  assert.equal(result.value.id, 'R1')
  const found = machine(getArgs(['--id', 'R1']))
  assert.equal(found.value.delivery_state, 'pending')
  assert.equal(existsSync(join(receiver, '.orch/state/requests/R1.json')), true)
})

test('답 알림의 영수증 id 가 없어도 기록은 그대로고 REQUEST-SEND-FAIL 이다', () => {
  send()
  orca({ runs: [{ id: 'rA', coordinator_handle: 'tA' }], terminals: [{ handle: 'tA', agentIdentity: 'claude' }], send_no_id: true })
  const r = request(['accept', '--id', 'R1', '--repo', receiver])
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(record(receiver, 'R1').state, 'sent')
})

test('시간 초과와 영수증 id 없음은 전달 미확인이고 거절 봉투만 확정 실패다', () => {
  const timedOut = noticeOutcome({ ok: false, error: '시간 초과', timedOut: true })
  assert.equal(timedOut.ok, false)
  assert.equal(!timedOut.ok && timedOut.unconfirmed, true)
  const rejectedWhileTimedOut = noticeOutcome({ ok: false, error: '시간 초과', timedOut: true, rejected: true })
  assert.equal(!rejectedWhileTimedOut.ok && rejectedWhileTimedOut.unconfirmed, true)
  const rejected = noticeOutcome({ ok: false, error: '거절', rejected: true })
  assert.equal(rejected.ok, false)
  assert.equal(!rejected.ok && rejected.unconfirmed, undefined)
  const missing = noticeOutcome({ ok: true, data: {} })
  assert.equal(missing.ok, false)
  assert.equal(!missing.ok && missing.unconfirmed, true)
  assert.match(!missing.ok ? missing.error : '', /메시지 id/)
  assert.deepEqual(noticeOutcome({ ok: true, data: { message: { id: 'm1' } } }), { ok: true, id: 'm1' })
  const crash = noticeOutcome({ ok: false, error: '종료 코드 1' })
  assert.equal(!crash.ok && crash.unconfirmed, true)
})

test('요청 출력에 번호와 제목이 함께 나옴', () => {
  const sent = send()
  assert.ok(sent.lines[0].endsWith(' 요청 1 「로그인 고침」'), sent.lines.join('\n'))
  for (const line of [
    request(['accept', '--id', 'R1', '--repo', receiver, '--run', 'rB']).lines.at(-1),
    request(['list', '--repo', receiver]).lines[0],
    request(['done', '--id', 'R1', '--repo', receiver, '--no-knowledge', '점검했다']).lines.at(-1),
  ])
    assert.ok(line?.includes('요청 1 「로그인 고침」'), line)
})

test('받은 메인은 받음, 보류, 완료를 보내고 보낸 쪽 보드가 따라 바뀐다', () => {
  send()
  const accepted = request(['accept', '--id', '1', '--repo', receiver, '--run', 'rB'])
  assert.deepEqual(accepted.lines, ['REQUEST-ACCEPTED R1 to=rA 요청 1 「로그인 고침」'])
  assert.match(sends().at(-1)!.join(' '), /요청 받음 · receiver 가 받음 · 「로그인 고침」 \(요청 1\)/)
  assert.equal(record(receiver, 'R1').state, 'accepted')
  assert.equal(sends().at(-1)![sends().at(-1)!.indexOf('--to') + 1], 'run:rA')
  assert.ok(
    board(sender)[0].details.some((d: unknown) => /요청 받음/.test(typeof d === 'string' ? d : (d as Json).text)),
    JSON.stringify(board(sender)[0]),
  )
  assert.equal(request(['hold', '--id', 'R1', '--repo', receiver]).code, 2)
  assert.deepEqual(request(['hold', '--id', 'R1', '--reason', '다른 일 먼저', '--repo', receiver]).lines, ['REQUEST-HELD R1 to=rA 요청 1 「로그인 고침」'])
  assert.deepEqual(request(['done', '--id', 'r1', '--repo', receiver, '--no-knowledge', '점검했다']).lines, ['REQUEST-DONE R1 to=rA 요청 1 「로그인 고침」'])
  assert.equal(board(sender)[0].status, 'done')
  assert.equal(board(receiver)[0].status, 'done')
  assert.deepEqual(request(['fail', '--id', 'R1', '--reason', 'x', '--repo', receiver]).lines, ['REQUEST-CLOSED R1 done'])
})

test('받은 뒤에는 거절할 수 없고 없는 번호는 알린다', () => {
  send()
  request(['accept', '--id', 'R1', '--repo', receiver])
  const r = request(['reject', '--id', 'R1', '--reason', '안 함', '--repo', receiver])
  assert.equal(r.code, 3)
  assert.deepEqual(r.lines, ['REQUEST-REFUSED R1 accepted reject'])
  assert.equal(request(['accept', '--id', 'R9', '--repo', receiver]).lines[0], `REQUEST-UNKNOWN R9 ${receiver}`)
})

test('보낸 Run 이 끝났으면 답은 보낸 저장소의 지금 메인에게 간다', () => {
  send()
  register(sender, 'rA2')
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rA2', coordinator_handle: 'tA2' },
      { id: 'rB', coordinator_handle: 'tB' },
    ],
    terminals: [
      { handle: 'tA', connected: true },
      { handle: 'tA2', agentIdentity: 'claude' },
      { handle: 'tB', agentIdentity: 'claude' },
    ],
  })
  assert.deepEqual(request(['reject', '--id', 'R1', '--reason', '이미 하는 일', '--repo', receiver]).lines, ['REQUEST-REJECTED R1 to=rA2 요청 1 「로그인 고침」'])
})

// 2026-11-30 fos-home-infra R8: 보낸 Run 이 끝났고 보낸 저장소에 메인도 없어 done 이 REQUEST-SEND-FAIL 로 계속 실패했다
test('보낸 Run 이 끝났고 보낸 저장소에 메인도 없으면 보내지 않고 상태를 바꾼 뒤 경고한다', () => {
  send()
  assert.equal(request(['accept', '--id', 'R1', '--repo', receiver]).code, 0)
  const before = sends().length
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rB', coordinator_handle: 'tB' },
    ],
    terminals: [
      { handle: 'tA', connected: false },
      { handle: 'tB', agentIdentity: 'claude' },
    ],
    send_fails: true,
  })
  const r = request(['done', '--id', 'R1', '--reason', '마침', '--repo', receiver, '--no-knowledge', '점검했다'])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.deepEqual(r.lines, [`REQUEST-NOTIFY-SKIP R1 보낸 Run rA 이 끝났고 sender 에 메인이 없다`, 'REQUEST-DONE R1 to=rA 요청 1 「로그인 고침」'])
  assert.equal(sends().length, before)
  assert.equal(record(receiver, 'R1').state, 'done')
  assert.equal(board(receiver)[0].status, 'done')
  assert.equal(board(sender)[0].status, 'done')
})

test('보낸 Run 이 살아 있는지 모르면 보내기가 성공해야만 상태를 바꾼다', () => {
  send()
  rmSync(join(tmp, 'run-list.count'), { force: true })
  orca({ runs: [{ id: 'rB', coordinator_handle: 'tB' }], terminals: [{ handle: 'tB', agentIdentity: 'claude' }], send_fails: true, run_list_ok: 1 })
  const r = request(['reject', '--id', 'R1', '--reason', '안 함', '--repo', receiver])
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(record(receiver, 'R1').state, 'sent')
})

test('보내기가 실패한 답은 기록과 보드를 바꾸지 않는다', () => {
  send()
  orca({ runs: [{ id: 'rA', coordinator_handle: 'tA' }], terminals: [{ handle: 'tA', agentIdentity: 'claude' }], send_fails: true })
  const r = request(['accept', '--id', 'R1', '--repo', receiver])
  assert.equal(r.code, 1)
  assert.match(r.lines[0], /^REQUEST-SEND-FAIL R1 /)
  assert.equal(record(receiver, 'R1').state, 'sent')
})

test('list 는 번호 순으로 내고 --open 은 끝난 요청을 뺀다', () => {
  send()
  send()
  request(['reject', '--id', 'R2', '--reason', '중복', '--repo', receiver])
  assert.deepEqual(request(['list', '--repo', receiver]).lines, ['REQUEST R1 sent from=sender 요청 1 「로그인 고침」', 'REQUEST R2 rejected from=sender 요청 2 「로그인 고침」'])
  assert.deepEqual(request(['list', '--open', '--repo', receiver]).lines, ['REQUEST R1 sent from=sender 요청 1 「로그인 고침」'])
})

test('보드 줄 규칙에 걸리는 이유(기다림 문장, 줄 안의 ✓)는 빼고 머리만 보드에 쓴다', () => {
  assert.equal(send().code, 0)
  const reason = '상대 팀 답을 기다리는 중이라 보류한다'
  const held = request(['hold', '--id', 'R1', '--repo', receiver, '--reason', reason])
  assert.equal(held.code, 0, held.lines.join('\n') + held.stderr)
  assert.ok(!`${held.lines.join('\n')}${held.stderr}`.includes('BOARD-FAIL'), held.lines.join('\n') + held.stderr)
  assert.equal(record(receiver, 'R1').reason, reason)
  const texts = board(receiver)[0].details.map((d: unknown) => (typeof d === 'string' ? d : (d as Json).text)) as string[]
  const line = texts.find((text) => text.includes('요청 보류'))
  assert.ok(line, JSON.stringify(texts))
  assert.match(line!, /요청 보류$/)
})

// 2026-11-20 오탐: 긴 이유를 붙인 done 이 요청은 끝냈지만 보드 줄 쓰기에서 BOARD-FAIL(단계 줄 본문은 80자 안이다)로 실패했다
test('긴 이유는 보드 줄에서 80자 안으로 줄이고 기록에는 그대로 남긴다', () => {
  assert.equal(send().code, 0)
  const reason = '설정 파일의 키 이름을 바꾸고 관련 테스트를 모두 고쳤으며 배포 뒤 확인까지 마쳤다. 남은 일은 다음 요청에서 다룬다고 합의했다'
  const done = request(['done', '--id', 'R1', '--repo', receiver, '--reason', reason, '--no-knowledge', '점검했다'])
  assert.equal(done.code, 0, done.lines.join('\n') + done.stderr)
  assert.ok(!`${done.lines.join('\n')}${done.stderr}`.includes('BOARD-FAIL'), done.lines.join('\n') + done.stderr)
  assert.equal(record(receiver, 'R1').reason, reason)
  for (const repo of [receiver, sender]) {
    const texts = board(repo)[0].details.map((d: unknown) => (typeof d === 'string' ? d : (d as Json).text)) as string[]
    const line = texts.find((text) => text.includes('요청 완료'))
    assert.ok(line, JSON.stringify(texts))
    assert.ok([...line!].length <= 80, line)
    assert.match(line!, /요청 완료: 설정 파일의 키 이름을 바꾸고.*…$/)
  }
})

test('알림 제목은 답마다 받은 저장소를 주어로 쓰고 길면 요청 제목만 줄인다', () => {
  const record = { number: 46, title: '보드 단계 정리', repo: '/x/fos-skills', from: { repo: '/x/ai-analysis', run: 'r', terminal: null } }
  assert.equal(noticeSubject('REQUEST', record), '새 요청 · ai-analysis 가 보냄 · 「보드 단계 정리」 (요청 46)')
  assert.equal(noticeSubject('REQUEST-HELD', record), '요청 보류 · fos-skills 가 보류함 · 「보드 단계 정리」 (요청 46)')
  assert.equal(noticeSubject('REQUEST-DONE', record), '요청 완료 · fos-skills 가 완료함 · 「보드 단계 정리」 (요청 46)')
  const long = noticeSubject('REQUEST', { ...record, title: '가'.repeat(200) })
  assert.equal([...long].length, 120)
  assert.match(long, /…」 \(요청 46\)$/)
})

function live(extra: Json = {}): void {
  orca({
    runs: [
      { id: 'rA', coordinator_handle: 'tA' },
      { id: 'rB', coordinator_handle: 'tB' },
    ],
    terminals: [
      { handle: 'tA', agentIdentity: 'claude', connected: true },
      { handle: 'tB', agentIdentity: 'claude', connected: true },
    ],
    ...extra,
  })
}

function sendNamed(to: string, cwd = sender) {
  const done = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', SCRIPT, 'send', '--to', to, '--title', '로그인 고침', '--body', '로그인 오류를 고쳐 달라', '--repo', sender, '--run', 'rA'],
    { env, cwd, encoding: 'utf8' },
  )
  return { code: done.status ?? -1, lines: done.stdout.split('\n').filter(Boolean), stderr: done.stderr }
}

test('작업 폴더에 없는 --to 이름은 보낸 저장소 옆의 같은 이름 저장소로 보낸다', () => {
  const named = join(tmp, 'fos-skills')
  git(named)
  register(named, 'rB')
  const work = join(sender, 'src')
  mkdirSync(work)
  const r = sendNamed('fos-skills', work)
  assert.equal(r.code, 0, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${named} main=rB 요청 1 「로그인 고침」`)
  assert.equal(existsSync(join(work, 'fos-skills')), false)
})

test('없는 경로도 마지막 이름으로 저장소를 찾는다', () => {
  const named = join(tmp, 'fos-skills')
  git(named)
  register(named, 'rB')
  const r = sendNamed(join(tmp, 'missing', 'fos-skills'))
  assert.equal(r.code, 0, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${named} main=rB 요청 1 「로그인 고침」`)
})

test('Orca 에만 등록된 같은 표시 이름의 저장소로 보낸다', () => {
  mkdirSync(join(tmp, 'fos-skills'))
  const outside = join(tmp, 'outside', 'checked-out')
  git(outside)
  register(outside, 'rB')
  live({ repos: [{ path: outside, displayName: 'fos-skills' }] })
  const r = sendNamed('fos-skills')
  assert.equal(r.code, 0, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${outside} main=rB 요청 1 「로그인 고침」`)
})

test('옆 폴더와 Orca 등록이 같은 저장소면 한 번만 보낸다', () => {
  const named = join(tmp, 'fos-skills')
  git(named)
  register(named, 'rB')
  live({ repos: [{ path: named, displayName: 'fos-skills', kind: 'git' }] })
  const r = sendNamed('fos-skills')
  assert.equal(r.code, 0, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-SENT R1 repo=${named} main=rB 요청 1 「로그인 고침」`)
  assert.equal(sends().length, 1)
})

test('같은 이름이 없거나 둘 이상이면 보내지 않고 후보와 함께 2 로 끝난다', () => {
  const none = sendNamed('fos-skills')
  assert.equal(none.code, 2, none.stderr)
  assert.match(none.stderr, /이름 fos-skills 의 후보가 없다/)
  assert.equal(sends().length, 0)
  const sibling = join(tmp, 'fos-skills')
  git(sibling)
  const other = join(tmp, 'nested', 'fos-skills')
  git(other)
  live({ repos: [{ path: other, displayName: 'nested' }] })
  const many = sendNamed('fos-skills')
  assert.equal(many.code, 2, many.stderr)
  assert.match(many.stderr, /후보가 2개다/)
  assert.ok(many.stderr.includes(sibling), many.stderr)
  assert.ok(many.stderr.includes(other), many.stderr)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(sibling, '.orch/state/requests/R1.json')), false)
})

test('있는 파일은 이름이 아니어서 그 경로를 그대로 쓴다', () => {
  const named = join(tmp, 'fos-skills')
  git(named)
  register(named, 'rB')
  const file = join(sender, 'fos-skills')
  writeFileSync(file, 'not a repo\n')
  const r = sendNamed('fos-skills', sender)
  assert.equal(r.code, 3, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-NO-MAIN ${file}`)
  assert.equal(sends().length, 0)
})

test('있는 경로는 이름과 같아도 그 경로를 쓴다', () => {
  const named = join(tmp, 'fos-skills')
  git(named)
  register(named, 'rB')
  const decoy = join(tmp, 'decoy')
  git(decoy)
  live({ repos: [{ path: named, displayName: 'fos-skills' }] })
  const r = sendNamed(decoy)
  assert.equal(r.code, 3, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.equal(r.lines[0], `REQUEST-NO-MAIN ${decoy}`)
})

test('저장소 목록을 읽지 못하면 이름이 있어도 보내지 않는다', () => {
  const named = join(tmp, 'fos-skills')
  git(named)
  register(named, 'rB')
  live({ repo_list_fail: true })
  const r = sendNamed('fos-skills')
  assert.equal(r.code, 1, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.match(r.lines[0], /^REQUEST-REPO-FAIL /)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(named, '.orch/state/requests/R1.json')), false)
})

test('다른 저장소 안의 일반 폴더는 같은 이름이어도 후보가 아니다', () => {
  const outer = join(tmp, 'outer')
  git(outer)
  const plain = join(outer, 'fos-skills')
  mkdirSync(plain)
  register(outer, 'rB')
  live({ repos: [{ path: plain, displayName: 'fos-skills', kind: 'git' }] })
  const listed = sendNamed('fos-skills')
  assert.equal(listed.code, 2, `${listed.lines.join('\n')}\n${listed.stderr}`)
  assert.match(listed.stderr, /후보가 없다/)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(outer, '.orch/state/requests/R1.json')), false)

  const ceiling = env.GIT_CEILING_DIRECTORIES
  env.GIT_CEILING_DIRECTORIES = dirname(tmp)
  git(tmp)
  register(tmp, 'rB')
  mkdirSync(join(tmp, 'notes'))
  const sibling = sendNamed('notes')
  env.GIT_CEILING_DIRECTORIES = ceiling
  assert.equal(sibling.code, 2, `${sibling.lines.join('\n')}\n${sibling.stderr}`)
  assert.match(sibling.stderr, /이름 notes 의 후보가 없다/)
  assert.equal(sends().length, 0)
  assert.equal(existsSync(join(tmp, '.orch/state/requests/R1.json')), false)
})

test('git 이 아닌 Orca 등록은 후보가 아니다', () => {
  const outside = join(tmp, 'outside', 'fos-skills')
  git(outside)
  register(outside, 'rB')
  live({ repos: [{ path: outside, displayName: 'fos-skills', kind: 'archive' }] })
  const r = sendNamed('fos-skills')
  assert.equal(r.code, 2, `${r.lines.join('\n')}\n${r.stderr}`)
  assert.match(r.stderr, /후보가 없다/)
  assert.equal(sends().length, 0)
})

test('연동 전송과 조회도 --to 이름으로 받는 저장소를 찾는다', () => {
  const named = join(tmp, 'fos-skills')
  git(named)
  register(named, 'rB')
  live({ repos: [{ path: named, displayName: 'fos-skills' }] })
  const file = join(tmp, 'body.md')
  writeFileSync(file, '로그인 오류를 고쳐 달라\n')
  const sent = machine(['send', '--to', 'fos-skills', '--repo', sender, '--run', 'rA', '--title', '로그인 고침', '--body-file', file, '--delivery-id', 'approved-1', '--json'])
  assert.equal(sent.code, 0, sent.stderr)
  assert.equal(sent.value.id, 'R1')
  const found = machine(['get', '--to', 'fos-skills', '--repo', sender, '--run', 'rA', '--delivery-id', 'approved-1', '--json'])
  assert.equal(found.code, 0, found.stderr)
  assert.equal(found.value.id, 'R1')
  git(join(tmp, 'nested', 'fos-skills'))
  live({ repos: [{ path: join(tmp, 'nested', 'fos-skills') }] })
  const ambiguous = cli(['send', '--to', 'fos-skills', '--repo', sender, '--run', 'rA', '--title', 't', '--body-file', file, '--delivery-id', 'approved-2', '--json'])
  assert.equal(ambiguous.status, 2, ambiguous.stdout + ambiguous.stderr)
  const value = JSON.parse(ambiguous.stdout) as Json
  assert.equal(value.code, 'REQUEST-USAGE')
  assert.match(String(value.reason), /후보가 2개다/)
  assert.match(String(value.reason), /fos-skills/)
})

test('보내는 요청의 본문 파일이 옛 handoff/ 면 새 폴더를 알리며 2 로 끝난다', () => {
  const old = join(sender, '.orch', 'handoff', 'pending', 'wt', 'req.md')
  mkdirSync(dirname(old), { recursive: true })
  writeFileSync(old, '본문')
  const result = cli(['send', '--to', receiver, '--repo', sender, '--run', 'rA', '--title', '고침', '--body-file', old])
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, /옛 handoff\/ 는 더 읽지 않는다/)
  assert.deepEqual(sends(), [], '요청을 보내지 않는다')
})

// --- 요청을 닫을 때의 지식 점검(docs/features/knowledge-harvest/spec.md REQ1~REQ3) ---

function knowledgeCandidate(id: string, topic: string, status: string, facts: { date: string; fact: string; from: string; source?: string }[]): void {
  const dir = join(receiver, '.orch/knowledge')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}.md`),
    renderKnowledge(
      { 종류: '새 사실', 층: 'team', 주제: topic, 상태: status, '적은 날': facts[0].date },
      facts.map((f) => ({ ...f, source: f.source ?? '' })),
    ),
  )
}

// 받는 쪽 보드 항목에 worker 줄을 단다. 기간은 at 부터 endedAt 까지다
function receiverWorkers(workers: Json[]): void {
  const to = record(receiver, 'R1').board.to as string
  const items = board(receiver).map((item) => (item.id === to ? { ...item, workers } : item))
  writeFileSync(join(receiver, '.omc/board.json'), JSON.stringify({ items }))
}

const worker = (worktree: string, at: string, endedAt: string | null) => ({ role: 'impl', dispatch: null, worktree, branch: null, pr: null, status: 'done', at, endedAt })
const SUMMARY_NONE = '지식 후보:\n- 지식 후보 없음: 점검했다'
const lastSend = () => JSON.stringify(sends().at(-1))
const file = (repo: string, id: string) => readFileSync(join(repo, '.orch/state/requests', `${id}.json`), 'utf8')

test('옛 요청을 지식 점검 없이 done, fail 로 닫으면 종료 코드 4 와 고치는 방법을 내고 기록과 보드를 그대로 둔다', () => {
  assert.equal(send().code, 0)
  const before = file(receiver, 'R1')
  const boards = [JSON.stringify(board(receiver)), JSON.stringify(board(sender))]
  const sent = sends().length
  for (const args of [['done'], ['fail', '--reason', '못 했다']]) {
    const r = request([...args, '--id', 'R1', '--repo', receiver])
    assert.equal(r.code, 4, r.lines.join('\n') + r.stderr)
    assert.equal(r.lines[0], 'REQUEST-KNOWLEDGE-REQUIRED R1')
    assert.match(r.lines[1], /--knowledge <후보 id> 나 --no-knowledge "<이유>"/)
  }
  const json = machine(['done', 'R1', '--repo', receiver, '--json'])
  assert.equal(json.code, 4)
  assert.equal(json.value.code, 'REQUEST-KNOWLEDGE-REQUIRED')
  assert.equal(file(receiver, 'R1'), before)
  assert.deepEqual([JSON.stringify(board(receiver)), JSON.stringify(board(sender))], boards)
  assert.equal(sends().length, sent)
})

test('연동 요청을 지식 점검 없이 닫으면 종료 코드 4 이고 요청은 그대로다', () => {
  assert.equal(machine(sendArgs()).code, 0)
  const result = join(tmp, 'result.json')
  writeFileSync(result, JSON.stringify({ merged_prs: [], deployment: 'not_required', summary: '확인했다' }))
  const before = file(receiver, 'R1')
  const done = machine(['done', 'R1', '--repo', receiver, '--scope-version', '1', '--result-file', result, '--json'])
  assert.equal(done.code, 4)
  assert.equal(done.value.code, 'REQUEST-KNOWLEDGE-REQUIRED')
  const text = request(['fail', '--id', 'R1', '--reason', '못 했다', '--repo', receiver])
  assert.equal(text.code, 4, text.lines.join('\n') + text.stderr)
  assert.equal(text.lines[0], 'REQUEST-KNOWLEDGE-REQUIRED R1')
  assert.equal(file(receiver, 'R1'), before)
})

test('--knowledge 로 닫으면 결과 요약 끝에 지식 후보 절이 붙고 get 과 답 알림에도 같은 절이 보인다', () => {
  assert.equal(machine(sendArgs()).code, 0)
  knowledgeCandidate('2026-12-10-aaaaaaaa', '배포 창', '후보', [{ date: '2026-12-10', fact: '배포는 화요일에 한다', from: '코디네이터', source: '실측' }])
  const result = join(tmp, 'result.json')
  writeFileSync(result, JSON.stringify({ merged_prs: [], deployment: 'not_required', summary: '확인했다' }))
  const done = machine(['done', 'R1', '--repo', receiver, '--scope-version', '1', '--result-file', result, '--knowledge', '2026-12-10-aaaaaaaa', '--json'])
  assert.equal(done.code, 0, done.stderr)
  const summary = '확인했다\n\n지식 후보:\n- 배포 창: 배포는 화요일에 한다 (2026-12-10-aaaaaaaa)'
  assert.equal(done.value.result.summary, summary)
  assert.equal(machine(getArgs(['--id', 'R1'])).value.result.summary, summary)
  assert.ok(lastSend().includes('지식 후보:\\n- 배포 창: 배포는 화요일에 한다 (2026-12-10-aaaaaaaa)'), lastSend())
})

test('--no-knowledge 로 닫으면 절이 없음 이유 한 줄이고, - 로 시작하는 이유도 받고 공백 이유는 사용 오류다', () => {
  assert.equal(send().code, 0)
  const blank = request(['done', '--id', 'R1', '--repo', receiver, '--no-knowledge', '   '])
  assert.equal(blank.code, 2, blank.lines.join('\n'))
  const r = request(['done', '--id', 'R1', '--repo', receiver, '--no-knowledge', '-설정만 바꿨다'])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.equal(record(receiver, 'R1').result.summary, '지식 후보:\n- 지식 후보 없음: -설정만 바꿨다')
})

test('--knowledge 와 --no-knowledge 를 함께 주면 사용 오류 2 다', () => {
  assert.equal(send().code, 0)
  const r = request(['done', '--id', 'R1', '--repo', receiver, '--knowledge', 'x', '--no-knowledge', '이유'])
  assert.equal(r.code, 2)
  assert.match(r.stderr, /함께 주지 않는다/)
  assert.equal(record(receiver, 'R1').state, 'sent')
})

test('보드 항목의 worker 가 일한 기간에 적은 후보가 있으면 옵션 없이도 닫히고, 다른 기간의 같은 이름 후보는 나오지 않는다', () => {
  assert.equal(send().code, 0)
  receiverWorkers([worker('wt-a', '2026-12-10T10:00:00', '2026-12-12T10:00:00')])
  knowledgeCandidate('2026-12-11-aaaaaaaa', '안쪽', '후보', [{ date: '2026-12-11', fact: '기간 안 사실', from: 'worker wt-a', source: '실측' }])
  knowledgeCandidate('2026-12-01-bbbbbbbb', '바깥', '후보', [{ date: '2026-12-01', fact: '기간 밖 사실', from: 'worker wt-a', source: '실측' }])
  const r = request(['done', '--id', 'R1', '--repo', receiver])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.equal(record(receiver, 'R1').result.summary, '지식 후보:\n- 안쪽: 기간 안 사실 (2026-12-11-aaaaaaaa)')
})

test('worker 후보와 --knowledge 가 같으면 한 번만 나오고, 뺀 후보는 빠지고 보류는 (출처 없음) 이 붙는다', () => {
  assert.equal(send().code, 0)
  receiverWorkers([worker('wt-a', '2026-12-10T10:00:00', '2026-12-12T10:00:00')])
  knowledgeCandidate('2026-12-11-aaaaaaaa', '같은 것', '후보', [{ date: '2026-12-11', fact: '사실 하나', from: 'worker wt-a', source: '실측' }])
  knowledgeCandidate('2026-12-11-bbbbbbbb', '보류 것', '보류', [{ date: '2026-12-11', fact: '출처 없는 사실', from: 'worker wt-a' }])
  knowledgeCandidate('2026-12-11-cccccccc', '뺀 것', '뺌: 일반 지식', [{ date: '2026-12-11', fact: '뺀 사실', from: 'worker wt-a', source: '실측' }])
  const r = request(['done', '--id', 'R1', '--repo', receiver, '--knowledge', '2026-12-11-aaaaaaaa'])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.equal(record(receiver, 'R1').result.summary, '지식 후보:\n- 같은 것: 사실 하나 (2026-12-11-aaaaaaaa)\n- 보류 것: 출처 없는 사실 (2026-12-11-bbbbbbbb) (출처 없음)')
})

test('worker 후보가 있는데 --no-knowledge 도 주면 닫히고 경고 줄이 나온다', () => {
  assert.equal(send().code, 0)
  receiverWorkers([worker('wt-a', '2026-12-10T10:00:00', '2026-12-12T10:00:00')])
  knowledgeCandidate('2026-12-11-aaaaaaaa', '안쪽', '후보', [{ date: '2026-12-11', fact: '기간 안 사실', from: 'worker wt-a', source: '실측' }])
  const r = request(['done', '--id', 'R1', '--repo', receiver, '--no-knowledge', '없다'])
  assert.equal(r.code, 0, r.lines.join('\n') + r.stderr)
  assert.ok(
    r.lines.some((line) => line.startsWith('REQUEST-KNOWLEDGE-WARN R1 ')),
    r.lines.join('\n'),
  )
  assert.equal(record(receiver, 'R1').result.summary, '지식 후보:\n- 안쪽: 기간 안 사실 (2026-12-11-aaaaaaaa)')
})

test('없는 후보 id 나 뺀 후보 id 를 --knowledge 로 주면 종료 코드 2 와 REQUEST-KNOWLEDGE-UNKNOWN 이다', () => {
  assert.equal(send().code, 0)
  knowledgeCandidate('2026-12-11-cccccccc', '뺀 것', '뺌: 일반 지식', [{ date: '2026-12-11', fact: '뺀 사실', from: '코디네이터', source: '실측' }])
  for (const id of ['2026-12-11-ffffffff', '2026-12-11-cccccccc']) {
    const r = request(['done', '--id', 'R1', '--repo', receiver, '--knowledge', id])
    assert.equal(r.code, 2, r.lines.join('\n') + r.stderr)
    assert.deepEqual(r.lines, [`REQUEST-KNOWLEDGE-UNKNOWN R1 ${id}`])
    const json = machine(['done', 'R1', '--repo', receiver, '--knowledge', id, '--json'])
    assert.equal(json.code, 2)
    assert.equal(json.value.code, 'REQUEST-KNOWLEDGE-UNKNOWN')
  }
  assert.equal(record(receiver, 'R1').state, 'sent')
})

test('결과 파일 없이 이유만 적어 닫은 옛 요청은 PR 근거가 없으면 배포가 unknown 이고 요약이 절이다', () => {
  assert.equal(send().code, 0)
  assert.equal(request(['fail', '--id', 'R1', '--reason', '못 했다', '--repo', receiver, '--no-knowledge', '점검했다']).code, 0)
  assert.deepEqual(record(receiver, 'R1').result, { merged_prs: [], deployment: 'unknown', summary: SUMMARY_NONE })
  assert.deepEqual(record(receiver, 'R1').knowledge.lines, ['지식 후보 없음: 점검했다'])
})

test('닫은 뒤 후보를 뺌으로 바꾸거나 새 후보를 적어도 결과 요약은 그대로다', () => {
  assert.equal(machine(sendArgs()).code, 0)
  knowledgeCandidate('2026-12-10-aaaaaaaa', '배포 창', '후보', [{ date: '2026-12-10', fact: '배포는 화요일에 한다', from: '코디네이터', source: '실측' }])
  assert.equal(request(['fail', '--id', 'R1', '--reason', '못 했다', '--repo', receiver, '--knowledge', '2026-12-10-aaaaaaaa']).code, 0)
  const before = machine(getArgs(['--id', 'R1'])).value.result.summary
  knowledgeCandidate('2026-12-10-aaaaaaaa', '배포 창', '뺌: 일반 지식', [{ date: '2026-12-10', fact: '배포는 화요일에 한다', from: '코디네이터', source: '실측' }])
  knowledgeCandidate('2026-12-14-bbbbbbbb', '새 것', '후보', [{ date: '2026-12-14', fact: '새 사실', from: '코디네이터', source: '실측' }])
  assert.equal(machine(getArgs(['--id', 'R1'])).value.result.summary, before)
  assert.match(before, /배포 창: 배포는 화요일에 한다/)
})

test('거절과 지식 묶음 요청의 done 은 옵션 없이 닫히고, 묶음 요청은 요약을 바꾸지 않고 요청 글에 지식 옵션이 없다', () => {
  assert.equal(send().code, 0)
  assert.ok(lastSend().includes('--knowledge <후보 id> 나 --no-knowledge'), lastSend())
  assert.equal(request(['reject', '--id', 'R1', '--reason', '안 한다', '--repo', receiver]).code, 0)
  assert.equal(record(receiver, 'R1').result, undefined)
  for (const id of ['knowledge-2026-12-14-3', 'knowledge-2026-12-14-chat']) {
    const sent = machine(sendArgs().map((arg) => (arg === 'approved-1' ? id : arg)))
    assert.equal(sent.code, 0, sent.stderr)
    assert.ok(!lastSend().includes('--no-knowledge'), lastSend())
    const number = sent.value.id as string
    const result = join(tmp, `${id}.json`)
    const summary = '2026-12-10-aaaaaaaa\t넘김\thttps://github.com/o/r/pull/1'
    writeFileSync(result, JSON.stringify({ merged_prs: [], deployment: 'not_required', summary }))
    const done = machine(['done', number, '--repo', receiver, '--scope-version', '1', '--result-file', result, '--json'])
    assert.equal(done.code, 0, done.stderr)
    assert.equal(done.value.result.summary, summary)
  }
})

test('옛 요청과 연동 요청 모두 닫힌 답 알림 글에 절이 붙고, 받음 답 알림에는 붙지 않는다', () => {
  assert.equal(send().code, 0)
  assert.equal(request(['accept', '--id', 'R1', '--repo', receiver]).code, 0)
  assert.ok(!lastSend().includes('지식 후보:'), lastSend())
  assert.equal(request(['done', '--id', 'R1', '--repo', receiver, '--no-knowledge', '점검했다']).code, 0)
  assert.ok(lastSend().includes('지식 후보:\\n- 지식 후보 없음: 점검했다'), lastSend())
  const sent = machine(sendArgs())
  assert.equal(sent.code, 0, sent.stderr)
  const number = sent.value.id as string
  assert.equal(request(['accept', '--id', number, '--repo', receiver]).code, 0)
  assert.ok(!lastSend().includes('지식 후보:'), lastSend())
  assert.equal(request(['fail', '--id', number, '--reason', '못 했다', '--repo', receiver, '--no-knowledge', '점검했다']).code, 0)
  assert.ok(lastSend().includes('지식 후보:\\n- 지식 후보 없음: 점검했다'), lastSend())
})
