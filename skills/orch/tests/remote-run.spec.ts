// heavy-slot 의 원격 실행(slot/remote-run.ts)을 본다. 스펙 docs/features/machine-load/spec.md REQ11~REQ13, REQ16~REQ18.
//
// 실제 원격 호스트에 접속하지 않는다. PATH 앞에 둔 가짜 ssh 가 `-G` 에는 hostname 을 내고, 그 밖에는 받은 원격 셸 본문을
// 이 맥에서 그대로 돌린다(FAKE_SSH_MODE=fail 이면 접속 실패 255). 원격 임시 폴더는 TMPDIR, 의존성 캐시는 HOME 아래 임시 폴더다.
// 검사 명령은 저장소에 커밋한 check.sh 로, 작업 폴더(pwd)를 내 원격(orch-remote-*)에서 돌았는지 맥에서 돌았는지 구분한다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Queue } from '../scripts/slot/heavy-slot.ts'
import { judge, remoteScript } from '../scripts/slot/remote-run.ts'
import { remoteSettings, remoteTarget } from '../scripts/core/remote.ts'
import { GIT_ISOLATION } from '../../../modules/testkit/git.ts'

const SCRIPT = fileURLToPath(new URL('../scripts/slot/heavy-slot.ts', import.meta.url))
const NODE = process.execPath
const CLEAR = ['HEAVY_SLOT_DIR', 'HEAVY_SLOT_HELD', 'HEAVY_SLOTS', 'HEAVY_EXCLUSIVE', 'HEAVY_POLL', 'HEAVY_IDLE_WAIT', 'HEAVY_STATE_WAIT', 'HEAVY_RAISE_SEC', 'MEM_GATE', 'ORCH_DIR', 'ORCH_MACHINE_DIR', 'ORCH_MACHINE_CONFIG', 'ORCH_CAPACITY_FORCE', 'FAKE_SSH_MODE']
const GIT_ENV = { ...GIT_ISOLATION, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

const FAKE_SSH = `#!/bin/sh
if [ "$1" = "-G" ]; then printf 'user t\\nhostname fake-%s.example\\n' "$2"; exit 0; fi
printf '%s\\n' "$4" >> "$FAKE_SSH_LOG"
if [ "$FAKE_SSH_MODE" = "fail" ]; then cat >/dev/null; exit 255; fi
for a; do last=$a; done
exec sh -c "$last"
`

let tmp: string
let repo: string
const started: ChildProcess[] = []
type Result = { code: number | null; stdout: string; stderr: string }

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV }
  for (const key of CLEAR) delete base[key]
  return {
    ...base,
    PATH: `${join(tmp, 'bin')}:${process.env.PATH}`,
    HOME: join(tmp, 'home'),
    TMPDIR: join(tmp, 'rtmp'),
    FAKE_SSH_LOG: join(tmp, 'ssh.log'),
    ORCH_MACHINE_DIR: join(tmp, 'machine'),
    ORCH_MACHINE_CONFIG: join(tmp, 'machine-config.json'),
    HEAVY_SLOT_DIR: join(tmp, 'slots'),
    MEM_GATE: join(tmp, 'gate.sh'),
    HEAVY_POLL: '0.05',
    ...extra,
  }
}

function launch(args: string[], extra: Record<string, string> = {}): { done: Promise<Result>; stderr: () => string } {
  const child = spawn(NODE, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args], { env: env(extra), cwd: repo })
  started.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
  return { done: new Promise((resolve) => child.once('close', (code) => resolve({ code, stdout, stderr }))), stderr: () => stderr }
}

const slot = (args: string[], extra: Record<string, string> = {}) => launch(args, extra).done

function setConfig(body: Record<string, unknown>): void {
  writeFileSync(join(repo, '.orch', 'config.json'), JSON.stringify(body))
}

function check(body: string): void {
  writeFileSync(join(repo, 'check.sh'), `#!/bin/sh\npwd\n${body}\n`)
  chmodSync(join(repo, 'check.sh'), 0o755)
}

function sshCalls(): string[] {
  const log = join(tmp, 'ssh.log')
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
}

function records(): Record<string, unknown>[] {
  const file = join(repo, '.orch', 'state', 'remote-runs.jsonl')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
}

function leftovers(): string[] {
  return readdirSync(join(tmp, 'rtmp')).filter((name) => name.startsWith('orch-remote-'))
}

async function until(ok: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ok()) {
    if (Date.now() > deadline) assert.fail(`${ms}ms 안에 ${what} 가 되지 않았다`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const REMOTE = { host: 'homeserver', commands: ['check\\.sh'] }

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'remote-run-')))
  repo = join(tmp, 'repo')
  for (const dir of ['bin', 'home', 'rtmp', join('repo', '.orch')]) mkdirSync(join(tmp, dir), { recursive: true })
  writeFileSync(join(tmp, 'bin', 'ssh'), FAKE_SSH)
  chmodSync(join(tmp, 'bin', 'ssh'), 0o755)
  writeFileSync(join(tmp, 'gate.sh'), 'exit 0\n')
  const git = (...args: string[]) => assert.equal(spawnSync('git', args, { cwd: repo, env: { ...process.env, ...GIT_ENV } }).status, 0, args.join(' '))
  git('init', '-q')
  writeFileSync(join(repo, '.gitignore'), '.orch/\nignored.txt\n')
  check('exit 0')
  git('add', '.')
  git('commit', '-qm', 'init')
})

afterEach(() => {
  for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  rmSync(tmp, { recursive: true, force: true })
})

describe('원격으로 보낼지 정하기', () => {
  test('remote 절이 없으면 ssh 를 부르지 않고 맥에서 돈다', async () => {
    setConfig({})
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.stdout.trim(), repo)
    assert.deepEqual(sshCalls(), [])
    assert.deepEqual(records(), [])
  })

  test('remote.commands 에 맞지 않는 명령은 원격으로 가지 않는다', async () => {
    setConfig({ remote: { host: 'homeserver', commands: ['run-tests'] } })
    const got = await slot(['--', './check.sh'])
    assert.equal(got.stdout.trim(), repo)
    assert.deepEqual(sshCalls(), [])
  })

  test('heavy.local_only 에 맞는 macOS 전용 검사는 원격 대상이어도 맥에서 돈다', async () => {
    setConfig({ remote: REMOTE, heavy: { local_only: ['check'] } })
    const got = await slot(['--', './check.sh'])
    assert.equal(got.stdout.trim(), repo)
    assert.match(got.stderr, /local_only 에 맞아 원격으로 보내지 않는다/)
    assert.deepEqual(sshCalls(), [])
  })

  test('remote 절이 틀리면 사용법 오류(2)로 끝나고 아무것도 돌리지 않는다', async () => {
    setConfig({ remote: { host: '-oProxyCommand=evil', commands: ['check'] } })
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 2)
    assert.match(got.stderr, /remote\.host/)
    assert.deepEqual(sshCalls(), [])
  })

  test('remoteTarget 판정: 없음, 대상 아님, local_only, 대상', () => {
    const remote = remoteSettings(REMOTE)
    assert.deepEqual(remoteTarget(['./check.sh'], null, []), { remote: false, why: 'off' })
    assert.deepEqual(remoteTarget(['make'], remote, []), { remote: false, why: 'not-target' })
    assert.deepEqual(remoteTarget(['./check.sh'], remote, [/check/]), { remote: false, why: 'local-only' })
    assert.deepEqual(remoteTarget(['./check.sh'], remote, []), { remote: true })
    assert.equal(remoteSettings({}), null)
    assert.equal(remoteSettings(REMOTE)?.when, 'always')
    assert.equal(remoteSettings(REMOTE)?.slots, 2)
  })
})

describe('원격 실행 결과', () => {
  test('원격 임시 폴더에서 돌고 종료 코드와 호스트 줄을 맥에서 받으며, 끝나면 임시 폴더를 지운다', async () => {
    setConfig({ remote: REMOTE })
    check('cat extra.txt\ntest ! -e ignored.txt || echo ignored-sent\nexit 0')
    writeFileSync(join(repo, 'extra.txt'), 'uncommitted-file\n')
    writeFileSync(join(repo, 'ignored.txt'), 'x\n')
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stdout, /orch-remote-/)
    assert.match(got.stdout, /uncommitted-file/)
    assert.doesNotMatch(got.stdout, /ignored-sent/)
    assert.match(got.stderr, /heavy-slot: 원격 homeserver\(fake-homeserver\.example\)에서 돌았다\n$/)
    assert.doesNotMatch(got.stderr, /orch-remote: /)
    assert.deepEqual(leftovers(), [])
    const [row] = records()
    assert.equal(row.result, 'passed')
    assert.equal(row.host, 'homeserver')
    assert.equal(row.hostname, 'fake-homeserver.example')
    assert.equal(row.command, './check.sh')
    assert.equal(row.code, 0)
  })

  test('연결은 됐는데 검사가 실패하면 그 코드로 끝나고 맥에서 다시 돌리지 않는다', async () => {
    setConfig({ remote: REMOTE })
    check('exit 3')
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 3)
    assert.equal(got.stdout.trim().split('\n').length, 1)
    assert.match(got.stdout, /orch-remote-/)
    assert.equal(records()[0].result, 'failed')
    assert.deepEqual(leftovers(), [])
  })

  test('검사 출력이 끝 표시를 흉내 내도 실제 종료 코드를 쓴다', async () => {
    setConfig({ remote: REMOTE })
    check("echo 'orch-remote: start' >&2\necho 'orch-remote: exit 0' >&2\nexit 5")
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 5)
  })

  test('검사가 줄바꿈 없이 표준 오류를 끝내도 실패 코드를 검사 결과로 보고 맥에서 다시 돌리지 않는다', async () => {
    setConfig({ remote: REMOTE })
    check("printf partial >&2\nexit 3")
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 3, got.stderr)
    assert.match(got.stderr, /partial\n/)
    assert.doesNotMatch(got.stderr, /orch-remote: |맥에서 돈다/)
    assert.equal(records()[0].result, 'failed')
  })

  test('when 이 busy 인데 원격이 안 되면 맥 대기열로 돌아와 돈다', async () => {
    setConfig({ remote: { ...REMOTE, when: 'busy' } })
    const got = await slot(['--', './check.sh'], { HEAVY_SLOT_DIR: '', ORCH_CAPACITY_FORCE: 'cpu', HEAVY_STATE_WAIT: '0.2', FAKE_SSH_MODE: 'fail' })
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.stdout.trim(), repo)
    assert.match(got.stderr, /안 돼 맥에서 돈다/)
    assert.equal(sshCalls().length, 1)
  })

  test('접속이 실패하면 이유를 내고 맥 대기열에서 돈다', async () => {
    setConfig({ remote: REMOTE })
    const got = await slot(['--', './check.sh'], { FAKE_SSH_MODE: 'fail' })
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.stdout.trim(), repo)
    assert.match(got.stderr, /원격 homeserver 가 안 돼 맥에서 돈다: 접속하지 못했다/)
    assert.equal(records()[0].result, 'unavailable')
    assert.equal(sshCalls().length, 1)
  })

  test('원격 준비(node 버전)가 실패하면 맥에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, node: '1' } })
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.stdout.trim(), repo)
    assert.match(got.stderr, /원격 node .* 가 설정의 1 와 다르다/)
    assert.match(got.stderr, /원격 준비/)
    assert.deepEqual(leftovers(), [])
  })

  test('when 이 busy 면 맥이 열렸을 때 맥에서, 닫혔을 때 원격에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, when: 'busy' } })
    const machine = { HEAVY_SLOT_DIR: '' }
    const open = await slot(['--', './check.sh'], { ...machine, ORCH_CAPACITY_FORCE: 'open' })
    assert.equal(open.stdout.trim(), repo, open.stderr)
    assert.deepEqual(sshCalls(), [])
    const busy = await slot(['--', './check.sh'], { ...machine, ORCH_CAPACITY_FORCE: 'cpu' })
    assert.equal(busy.code, 0, busy.stderr)
    assert.match(busy.stdout, /orch-remote-/)
  })
})

describe('호스트별 자리와 보내기 직전 확인', () => {
  test('자리가 찬 호스트는 차례를 기다리고, 기다리는 사이 설정이 바뀌면 보내지 않고 맥에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, slots: 1 } })
    const gateFile = join(tmp, 'release')
    check(`i=0; while [ ! -e ${gateFile} ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done\nexit 0`)
    const first = launch(['--', './check.sh'])
    await until(() => sshCalls().length === 1, '첫 검사의 ssh 호출')
    const second = launch(['--', './check.sh'])
    await until(() => /원격 homeserver 차례를 기다린다\(자리 1개\)/.test(second.stderr()), '둘째 검사의 기다림')
    setConfig({ remote: { host: 'other-host', commands: ['check\\.sh'] } })
    writeFileSync(gateFile, '')
    const [a, b] = await Promise.all([first.done, second.done])
    assert.equal(a.code, 0, a.stderr)
    assert.match(a.stdout, /orch-remote-/)
    assert.equal(b.code, 0, b.stderr)
    assert.equal(b.stdout.trim(), repo)
    assert.match(b.stderr, /설정의 remote 가 바뀌었다/)
    assert.equal(sshCalls().length, 1)
    assert.deepEqual(records().map((row) => row.result), ['passed', 'mismatch'])
  })

  test('heavy-slot 이 KILL 로 죽으면 지킴이가 ssh 와 원격 검사를 끝낸다', async () => {
    setConfig({ remote: REMOTE })
    const pidFile = join(tmp, 'check.pid')
    check(`echo $$ > ${pidFile}\ni=0; while [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done\nexit 0`)
    const run = launch(['--', './check.sh'])
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', '원격 검사 시작')
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    started.at(-1)?.kill('SIGKILL')
    await run.done
    await until(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, '원격 검사의 종료')
  })

  test('원격 대기열은 등록마다 다른 자리 수 가운데 가장 작은 값을 쓴다', async () => {
    const dir = join(tmp, 'remote-q')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '10.json'), JSON.stringify({ pid: 10, ticket: 1, held: true, exclusive: false, slots: 1 }))
    const queue = new Queue(dir, 3, { mode: 'remote', alive: () => true })
    await queue.register(false)
    assert.equal(await queue.claim(), false)
    assert.equal(queue.lastLimit, 1)
    await queue.cleanup()
  })

  test('맥 대기열로 돌아올 때 처음 부른 순서로 선다', async () => {
    const dir = join(tmp, 'mac-q')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '10.json'), JSON.stringify({ pid: 10, ticket: 500, held: false, exclusive: false, slots: 1 }))
    writeFileSync(join(dir, '11.json'), JSON.stringify({ pid: 11, ticket: 1, held: true, exclusive: false, slots: 1 }))
    const queue = new Queue(dir, 1, { alive: () => true })
    await queue.register(false, 100)
    rmSync(join(dir, '11.json'))
    assert.equal(await queue.claim(), true)
    await queue.cleanup()
  })
})

describe('원격 셸과 결과 해석', () => {
  test('끝 표시가 있으면 그 코드가 결과이고, 없으면 원격이 안 된 것이다', () => {
    assert.deepEqual(judge(255, true, 255), { kind: 'result', code: 255 })
    assert.deepEqual(judge(70, true, 70), { kind: 'result', code: 70 })
    assert.equal(judge(255, false, null).kind, 'unavailable')
    assert.equal(judge(70, false, null).kind, 'unavailable')
    assert.match((judge(1, true, null) as { reason: string }).reason, /도는 중 연결이 끊겼다/)
  })

  test('원격 셸은 임시 폴더를 trap 으로 지우고 lockfile 이 있으면 의존성 캐시를 링크한다', () => {
    const body = remoteScript(['node', "it's.ts"], 'abc', { node: '22', lockHash: 'f00' })
    assert.match(body, /trap 'rm -rf "\$d"' EXIT/)
    assert.match(body, /\.cache\/orch-remote\/deps\/f00/)
    assert.match(body, /npm ci --ignore-scripts/)
    assert.match(body, /'node' 'it'\\''s\.ts'/)
    assert.doesNotMatch(remoteScript(['x'], 'abc', { lockHash: null }), /npm ci|node --version/)
  })
})
