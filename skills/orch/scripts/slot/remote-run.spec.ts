// heavy-slot 의 원격 실행(slot/remote-run.ts)을 본다. 스펙 docs/features/machine-load/spec.md REQ11~REQ13, REQ16~REQ18.
//
// 실제 원격 호스트에 접속하지 않는다. PATH 앞에 둔 가짜 ssh 가 `-G` 에는 hostname 을 내고, 그 밖에는 받은 원격 셸 본문을
// 이 맥에서 그대로 돌린다(FAKE_SSH_MODE=fail 이면 접속 실패 255). 원격 임시 폴더는 TMPDIR, 의존성 캐시는 HOME 아래 임시 폴더다.
// 검사 명령은 저장소에 커밋한 check.sh 로, 작업 폴더(pwd)를 내 원격(orch-remote-*)에서 돌았는지 맥에서 돌았는지 구분한다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Queue } from './heavy-slot.ts'
import { gradleHash, judge, packList, remoteArgv, remoteScript } from './remote-run.ts'
import { remoteSettings, remoteTarget } from '../core/remote.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'

const SCRIPT = fileURLToPath(new URL('./heavy-slot.ts', import.meta.url))
const NODE = process.execPath
// 저장소 루트 기준 경로. 임시 저장소에도 같은 자리에 둔다
const RUN_TESTS_FILES = ['scripts/run-tests.ts', 'scripts/test-runner/run-tests-reporter.ts', 'scripts/test-runner/test-select.ts', 'scripts/test-runner/shard-times.ts', 'scripts/lib/is-main.ts']
const CLEAR = [
  'XDG_CACHE_HOME',
  'JAVA_HOME',
  'JAVA_TOOL_OPTIONS',
  'GRADLE_OPTS',
  'GRADLE_USER_HOME',
  'PLAYWRIGHT_BROWSERS_PATH',
  'FAKE_REMOTE_PATH',
  'HEAVY_SLOT_DIR',
  'HEAVY_SLOT_HELD',
  'HEAVY_SLOTS',
  'HEAVY_EXCLUSIVE',
  'HEAVY_POLL',
  'HEAVY_IDLE_WAIT',
  'HEAVY_STATE_WAIT',
  'HEAVY_RAISE_SEC',
  'MEM_GATE',
  'ORCH_DIR',
  'ORCH_MACHINE_DIR',
  'ORCH_MACHINE_CONFIG',
  'ORCH_CAPACITY_FORCE',
  'FAKE_SSH_MODE',
]
const GIT_ENV = { ...GIT_ISOLATION, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

const FAKE_SSH = `#!/bin/sh
if [ "$1" = "-G" ]; then printf 'user t\\nhostname fake-%s.example\\n' "$2"; exit 0; fi
printf '%s\\n' "$4" >> "$FAKE_SSH_LOG"
if [ "$FAKE_SSH_MODE" = "fail" ]; then cat >/dev/null; exit 255; fi
for a; do last=$a; done
printf '%s' "$last" > "$FAKE_SSH_LOG.script"
# 원격 PATH 를 흉내 낸다. 주면 맥의 PATH 대신 그 값으로 돈다
if [ -n "$FAKE_REMOTE_PATH" ]; then PATH=$FAKE_REMOTE_PATH; export PATH; fi
exec /bin/sh -c "$last"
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

function launch(args: string[], extra: Record<string, string> = {}, cwd = repo): { done: Promise<Result>; stderr: () => string } {
  const child = spawn(NODE, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args], { env: env(extra), cwd })
  started.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
  return { done: new Promise((resolve) => child.once('close', (code) => resolve({ code, stdout, stderr }))), stderr: () => stderr }
}

const slot = (args: string[], extra: Record<string, string> = {}, cwd = repo) => launch(args, extra, cwd).done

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

// 마지막 ssh 호출이 받은 원격 셸 본문. `sh -c '<본문>'` 의 작은따옴표 인용을 푼다
function sentScript(): string {
  const line = readFileSync(join(tmp, 'ssh.log.script'), 'utf8')
  assert.ok(line.startsWith("sh -c '") && line.endsWith("'"), line)
  return line.slice("sh -c '".length, -1).replaceAll(`'\\''`, "'")
}

// node 가 없는 원격 PATH. /usr/bin 에 node 가 있는 호스트(Linux 패키지 설치)에서도 없는 것처럼 보이게
// 앞자리에 둔 가짜 node 가 셸이 명령을 못 찾았을 때와 같은 127 로 끝난다
function noNodePath(): string {
  const bin = join(tmp, 'remote-no-node')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho "sh: node: not found" >&2\nexit 127\n')
  chmodSync(join(bin, 'node'), 0o755)
  return `${bin}:/usr/bin:/bin`
}

function records(): Record<string, unknown>[] {
  const file = join(repo, '.orch', 'state', 'remote-runs.jsonl')
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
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

  test('remoteTarget 판정: 없음, 대상 아님, local_only, 대상, HEAVY_LOCAL 로 이 맥 강제', () => {
    const remote = remoteSettings(REMOTE)
    assert.deepEqual(remoteTarget(['./check.sh'], null, []), { remote: false, why: 'off' })
    assert.deepEqual(remoteTarget(['make'], remote, []), { remote: false, why: 'not-target' })
    assert.deepEqual(remoteTarget(['./check.sh'], remote, [/check/]), { remote: false, why: 'local-only' })
    assert.deepEqual(remoteTarget(['./check.sh'], remote, []), { remote: true })
    assert.deepEqual(remoteTarget(['./check.sh'], remote, [], true), { remote: false, why: 'forced-local' })
    assert.deepEqual(remoteTarget(['make'], remote, [], true), { remote: false, why: 'not-target' })
    assert.equal(remoteSettings({}), null)
    assert.equal(remoteSettings(REMOTE)?.when, 'always')
    assert.equal(remoteSettings(REMOTE)?.slots, 2)
  })
})

describe('원격 실행 결과', () => {
  test('원격 의존성 캐시가 없는 첫 실행에서 설치한 뒤에도 검사의 TMPDIR 이 살아 있고, 끝나면 지운다', async () => {
    setConfig({ remote: REMOTE })
    check('test -d "$TMPDIR" || { echo "TMPDIR 없음: $TMPDIR" >&2; exit 9; }\ntouch "$TMPDIR/x"\ntest -d node_modules || exit 8')
    writeFileSync(join(repo, 'package.json'), '{}\n')
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n')
    // 가짜 npm: npm ci 대신 빈 node_modules 를 만든다
    const bin = join(tmp, 'remote-npm')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nmkdir -p node_modules\n')
    chmodSync(join(bin, 'npm'), 0o755)
    const got = await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: `${bin}:/usr/bin:/bin` })
    assert.equal(got.code, 0, got.stderr)
    assert.ok(existsSync(join(tmp, 'home', '.cache', 'orch-remote', 'deps')), '의존성 캐시를 만들었다')
    assert.deepEqual(leftovers(), [])
  })

  test('원격 임시 폴더는 보낸 파일을 추적하는 git 저장소이고, 검사의 TMPDIR 은 워크트리 밖의 따로 지우는 폴더다', async () => {
    setConfig({ remote: REMOTE })
    check('git rev-parse --show-toplevel\ngit ls-files\necho "tmp=$TMPDIR"\ntouch "$TMPDIR/left"')
    writeFileSync(join(repo, 'extra.txt'), 'x\n')
    writeFileSync(join(repo, 'ignored.txt'), 'x\n')
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 0, got.stderr)
    const [here, top, ...rest] = got.stdout.trim().split('\n')
    assert.equal(top, here, '원격 git 저장소의 루트가 푼 폴더다')
    const files = rest.filter((line) => !line.startsWith('tmp='))
    assert.ok(files.includes('check.sh') && files.includes('extra.txt'), files.join(','))
    assert.ok(!files.includes('ignored.txt'), '무시 대상은 보내지 않아 추적되지 않는다')
    const tmpLine = rest.find((line) => line.startsWith('tmp='))!.slice('tmp='.length)
    assert.match(tmpLine, /orch-remote-/)
    assert.ok(!tmpLine.startsWith(`${here}/`), `TMPDIR 이 워크트리 안이다: ${tmpLine}`)
    assert.deepEqual(leftovers(), [])
  })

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
    check('printf partial >&2\nexit 3')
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

  test('로컬 Java 가 없어도 맥이 바쁘면 원격 Gradle 을 실행한다', async () => {
    setConfig({ remote: { ...REMOTE, commands: ['gradlew'], when: 'busy' } })
    writeFileSync(join(repo, 'gradlew'), '#!/bin/sh\npwd\n', { mode: 0o755 })
    const got = await slot(['--', './gradlew', 'test'], {
      HEAVY_SLOT_DIR: '',
      ORCH_CAPACITY_FORCE: 'cpu',
      JAVA_HOME: join(tmp, 'missing-jdk'),
    })
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stdout, /orch-remote-/)
    assert.equal(sshCalls().length, 1)
  })

  test('원격 Gradle 에 연결하지 못하면 로컬 Java 를 확인하고 대기 없이 끝낸다', async () => {
    setConfig({ remote: { ...REMOTE, commands: ['gradlew'] } })
    const got = await slot(['--', './gradlew', 'test'], { FAKE_SSH_MODE: 'fail', JAVA_HOME: join(tmp, 'missing-jdk') })
    assert.equal(got.code, 127, got.stderr)
    assert.match(got.stderr, /접속하지 못했다/)
    assert.match(got.stderr, /Gradle 을 시작할 Java 를 실행하지 못했다/)
    assert.doesNotMatch(got.stderr, /waiting/)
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
    assert.deepEqual(
      records().map((row) => row.result),
      ['passed', 'mismatch'],
    )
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

describe('원격으로 보내는 명령줄', () => {
  // 파일 자신의 경로와 작업 폴더를 내고 받은 코드로 끝난다. 원격 사본이 돌았는지 맥 원본이 돌았는지 경로로 구분한다
  const CHECK_MJS = 'console.log(import.meta.filename)\nconsole.log(process.cwd())\nprocess.exit(Number(process.argv[2] ?? 0))\n'
  const MJS = { host: 'homeserver', commands: ['check\\.mjs'] }

  function remoteBin(): string {
    const bin = join(tmp, 'remote-bin')
    mkdirSync(bin, { recursive: true })
    spawnSync('ln', ['-sf', NODE, join(bin, 'node')])
    return `${bin}:/usr/bin:/bin`
  }

  function commitCheck(): void {
    writeFileSync(join(repo, 'check.mjs'), CHECK_MJS)
    mkdirSync(join(repo, 'sub'), { recursive: true })
    writeFileSync(join(repo, 'sub', 'keep.txt'), '')
  }

  test('맥의 node 절대경로와 워크트리 절대경로로 부르면 원격에는 PATH 의 node 와 워크트리 기준 상대 경로로 보낸다', async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(['--', NODE, join(repo, 'check.mjs'), '0'], { FAKE_REMOTE_PATH: remoteBin() })
    assert.equal(got.code, 0, got.stderr)
    const [file, cwd] = got.stdout.trim().split('\n')
    assert.match(file, /orch-remote-[^/]+\/check\.mjs$/, '원격 임시 폴더의 사본이 돌아야 한다')
    assert.match(cwd, /orch-remote-[^/]+$/)
    const sent = sentScript()
    assert.ok(sent.includes("'node' './check.mjs' '0'"), sent)
    assert.ok(!sent.includes(NODE), `맥의 node 경로를 보냈다: ${sent}`)
    assert.ok(!sent.includes(repo), `맥의 워크트리 경로를 보냈다: ${sent}`)
    assert.equal(records()[0].command, 'node ./check.mjs 0')
  })

  test('하위 폴더에서 부르면 원격에서도 같은 하위 폴더에서 돈다', async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(['--', NODE, '../check.mjs'], { FAKE_REMOTE_PATH: remoteBin() }, join(repo, 'sub'))
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stdout.trim().split('\n')[1], /orch-remote-[^/]+\/sub$/)
  })

  test('원격 검사가 127 로 끝나면(원격에 node 가 없음) 그 코드로 끝나고 맥에서 다시 돌리지 않는다', async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(['--', NODE, join(repo, 'check.mjs')], { FAKE_REMOTE_PATH: noNodePath() })
    assert.equal(got.code, 127, got.stderr)
    assert.equal(got.stdout, '')
    assert.equal(records()[0].result, 'failed')
  })

  test('워크트리 밖 절대경로가 있으면 원격으로 보내지 않고 맥에서 돈다', async () => {
    setConfig({ remote: MJS })
    commitCheck()
    const got = await slot(['--', NODE, 'check.mjs', '0', join(tmp, 'out')])
    assert.equal(got.code, 0, got.stderr)
    assert.equal(got.stdout.trim().split('\n')[0], join(repo, 'check.mjs'))
    assert.match(got.stderr, /원격 경로로 바꿀 수 없어 원격으로 보내지 않는다/)
    assert.deepEqual(sshCalls(), [])
  })

  test('remoteArgv 는 node 를 이름으로, 워크트리 안 절대경로를 ./ 로 시작하는 상대 경로로 바꾸고, 워크트리 밖을 가리키면 이유를 낸다', () => {
    const wt = '/w/tree'
    assert.deepEqual(remoteArgv(['/opt/node/bin/node', '/w/tree/scripts/run-tests.ts', '--x=/w/tree/a', 'rel'], wt, wt, '/opt/node/bin/node'), {
      argv: ['node', './scripts/run-tests.ts', '--x=./a', 'rel'],
      dir: '',
    })
    assert.deepEqual(remoteArgv(['node', '/w/tree/a.ts', '/w/tree/sub'], wt, '/w/tree/sub', '/x/node'), { argv: ['node', '../a.ts', '.'], dir: 'sub' })
    assert.match((remoteArgv(['node', 'a.ts', '--out', '/tmp/out'], wt, wt, '/x/node') as { reason: string }).reason, /\/tmp\/out/)
    assert.match((remoteArgv(['/usr/local/bin/python3', 'a.py'], wt, wt, '/x/node') as { reason: string }).reason, /python3/)
    assert.match((remoteArgv(['node', 'a.ts'], wt, '/elsewhere', '/x/node') as { reason: string }).reason, /\/elsewhere/)
    // 첫 조각이 워크트리 안 스크립트면 ./ 가 붙어 원격 sh 가 PATH 에서 찾지 않는다. --import 값도 패키지 이름으로 읽히지 않는다
    assert.deepEqual(remoteArgv(['/w/tree/check.sh'], wt, wt, '/x/node'), { argv: ['./check.sh'], dir: '' })
    assert.deepEqual(remoteArgv(['node', '--import', '/w/tree/loader.mjs', 'a.ts'], wt, wt, '/x/node'), { argv: ['node', '--import', './loader.mjs', 'a.ts'], dir: '' })
    // ../ 로 워크트리 안에 머물면 그대로, 밖으로 나가면 보내지 않는다. ..foo 는 워크트리 안 폴더 이름이다
    assert.deepEqual(remoteArgv(['node', '../a.ts'], wt, '/w/tree/sub', '/x/node'), { argv: ['node', '../a.ts'], dir: 'sub' })
    assert.match((remoteArgv(['node', '../../etc/a.ts'], wt, '/w/tree/sub', '/x/node') as { reason: string }).reason, /워크트리 밖/)
    assert.deepEqual(remoteArgv(['node', '/w/tree/..foo/a.ts'], wt, wt, '/x/node'), { argv: ['node', './..foo/a.ts'], dir: '' })
  })
})

describe('run-tests.ts 가 스스로 대기열을 거쳐 원격으로 갈 때', () => {
  // 실제 run-tests.ts 를 임시 저장소에 두고 --changed-all 로 부하와 관계없이 대기열 경로를 검사한다. orch 는 heavy-slot.ts 를 부르는 가짜다
  function setupRunTests(spec: string): Record<string, string> {
    for (const file of RUN_TESTS_FILES) {
      mkdirSync(dirname(join(repo, file)), { recursive: true })
      writeFileSync(join(repo, file), readFileSync(fileURLToPath(new URL(`../../../../${file}`, import.meta.url))))
    }
    mkdirSync(join(repo, 'tests'), { recursive: true })
    writeFileSync(join(repo, 'tests', 'ok.spec.ts'), spec)
    spawnSync('git', ['add', '.'], { cwd: repo, env: { ...process.env, ...GIT_ENV } })
    spawnSync('git', ['commit', '-qm', 'tests'], { cwd: repo, env: { ...process.env, ...GIT_ENV } })
    // 실행 설정 파일이 바뀌면 전체를 돌고 대기열을 거친다
    writeFileSync(join(repo, 'package.json'), '{}\n')
    const bin = join(tmp, 'bin')
    writeFileSync(join(bin, 'orch'), `#!/bin/sh\n[ "$1 $2" = "slot heavy" ] || exit 99\nshift 2\nexec ${shq(NODE)} --disable-warning=ExperimentalWarning ${shq(SCRIPT)} "$@"\n`)
    chmodSync(join(bin, 'orch'), 0o755)
    const tsc = join(tmp, 'tsc')
    mkdirSync(join(tsc, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(join(tsc, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(tsc, 'node_modules', '.bin', 'tsc'), 0o755)
    setConfig({ remote: { host: 'homeserver', commands: ['run-tests\\.ts'] } })
    return { FOS_TSC_DIR: tsc, RUN_TESTS_NO_RECORD: '1' }
  }

  function runTests(extra: Record<string, string>): Promise<Result> {
    const child = spawn(NODE, [join(repo, 'scripts', 'run-tests.ts'), '--changed', '--changed-all', '--base', 'HEAD'], { env: env(extra), cwd: repo })
    started.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    return new Promise((resolve) => child.once('close', (code) => resolve({ code, stdout, stderr })))
  }

  const shq = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
  const OK = "import test from 'node:test';\ntest('ok', () => {});\n"
  const FAIL = "import test from 'node:test';\nimport assert from 'node:assert';\ntest('no', () => { assert.equal(1, 2); });\n"

  function remotePath(): string {
    const bin = join(tmp, 'remote-bin')
    mkdirSync(bin, { recursive: true })
    spawnSync('ln', ['-sf', NODE, join(bin, 'node')])
    return `${bin}:/usr/bin:/bin`
  }

  test('원격 임시 폴더에서 고른 테스트와 tsc 가 돌고, 맥 경로를 보내지 않는다', async () => {
    const extra = setupRunTests(OK)
    const got = await runTests({ ...extra, FAKE_REMOTE_PATH: remotePath() })
    assert.equal(got.code, 0, got.stdout + got.stderr)
    assert.match(got.stdout, /^통과 tests\/ok\.spec\.ts /m)
    assert.match(got.stdout, /^통과 tsc /m)
    assert.match(got.stderr, /heavy-slot: 원격 homeserver\(fake-homeserver\.example\)에서 돌았다/)
    const sent = sentScript()
    assert.ok(sent.includes("'node' './scripts/run-tests.ts' '--with-tsc' 'tests/ok.spec.ts'"), sent)
    assert.ok(!sent.includes(repo) && !sent.includes(NODE), sent)
    assert.equal(records()[0].result, 'passed')
  })

  test('원격 테스트가 실패하면 바깥 run-tests.ts 도 실패 코드로 끝난다', async () => {
    const extra = setupRunTests(FAIL)
    const got = await runTests({ ...extra, FAKE_REMOTE_PATH: remotePath() })
    assert.equal(got.code, 1, got.stdout + got.stderr)
    assert.match(got.stdout, /^실패 tests\/ok\.spec\.ts /m)
    // 원격 결과 폴더는 지워지므로 실패 부분을 맥으로 받은 출력에 낸다. 끝 줄은 그대로 마지막이다
    assert.match(got.stdout, /^원격 로그 node\.log: /m)
    assert.match(got.stdout, /^✖ failing tests:$/m)
    assert.match(got.stdout, /AssertionError \[ERR_ASSERTION\]: 1 == 2/)
    assert.match(got.stdout.trimEnd().split('\n').at(-1)!, /^결과: 통과 1, 실패 1/)
    assert.deepEqual(leftovers(), [])
    assert.equal(records()[0].result, 'failed')
  })

  test('원격에 node 가 없어 127 로 끝나면 바깥 run-tests.ts 도 127 로 끝난다', async () => {
    const extra = setupRunTests(OK)
    const got = await runTests({ ...extra, FAKE_REMOTE_PATH: noNodePath() })
    assert.equal(got.code, 127, got.stdout + got.stderr)
    assert.deepEqual(
      records().map((row) => [row.result, row.code]),
      [['failed', 127]],
    )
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
    assert.match(body, /trap 'rm -rf "\$d" \$\{rt:\+"\$rt"\}' EXIT/)
    assert.match(body, /git -c init\.defaultBranch=main init -q && git -c core\.excludesFile=\/dev\/null add -A/)
    assert.match(body, /TMPDIR=\$rt\nexport TMPDIR/)
    assert.match(body, /\.cache\/orch-remote\/deps\/f00/)
    assert.match(body, /npm ci --ignore-scripts/)
    assert.match(body, /'node' 'it'\\''s\.ts'/)
    assert.doesNotMatch(remoteScript(['x'], 'abc', { lockHash: null }), /npm ci|node --version/)
    assert.match(remoteScript(['x'], 'abc', { lockHash: null, dir: "a b/c'd" }), /cd 'a b\/c'\\''d' \|\| exit 70\n/)
  })
})

// docs/features/instance-distribution/spec.md REQ9, 설계 design.md "무거운 검사 원격 실행 넓히기(PR1)" 와 DECISION1~3
describe('Gradle 과 브라우저 검사의 원격 준비', () => {
  const NODE_DIR = dirname(process.execPath)

  // 가짜 java. java -version 처럼 표준 오류에 버전 줄을 낸다
  function fakeJava(name: string, version: string, before = ''): string {
    const home = join(tmp, name)
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(join(home, 'bin', 'java'), `#!/bin/sh\n${before ? `echo '${before}' >&2\n` : ''}echo 'openjdk version "${version}" 2024-01-16' >&2\n`)
    chmodSync(join(home, 'bin', 'java'), 0o755)
    return home
  }

  // 가짜 npm. npm ci 대신 playwright-core/browsers.json 이 든 node_modules 를 만든다
  function playwrightDeps(revision: string, overrides: Record<string, string> = {}): string {
    writeFileSync(join(repo, 'package.json'), '{}\n')
    writeFileSync(join(repo, 'package-lock.json'), `{"lockfileVersion":3,"r":"${revision}","o":${JSON.stringify(overrides)}}\n`)
    const bin = join(tmp, 'remote-npm')
    mkdirSync(bin, { recursive: true })
    const json = JSON.stringify({
      browsers: [
        { name: 'chromium', revision },
        { name: 'chromium-headless-shell', revision },
        { name: 'webkit', revision, revisionOverrides: overrides },
      ],
    })
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\nmkdir -p node_modules/playwright-core\nprintf '%s' '${json}' > node_modules/playwright-core/browsers.json\n`)
    chmodSync(join(bin, 'npm'), 0o755)
    return `${bin}:${NODE_DIR}:/usr/bin:/bin`
  }

  function gradleRepo(): void {
    writeFileSync(join(repo, 'gradlew'), '#!/bin/sh\n')
    chmodSync(join(repo, 'gradlew'), 0o755)
    writeFileSync(join(repo, 'build.gradle.kts'), 'plugins { java }\n')
    check('echo "GUH=$GRADLE_USER_HOME"\necho "GOPTS=$GRADLE_OPTS"\necho "JTO=$JAVA_TOOL_OPTIONS"\necho "TMP=$TMPDIR"\ntest -L "$GRADLE_USER_HOME/gradle.properties" && echo linked\nexit 0')
  }

  test('JAVA_HOME 의 JDK 주 버전이 remote.jdk 와 같으면 원격에서 돌고, 다르면 원격 준비 실패로 맥에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, jdk: '21' } })
    const ok = await slot(['--', './check.sh'], { JAVA_HOME: fakeJava('jdk21', '21.0.2') })
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stdout, /orch-remote-/)
    const bad = await slot(['--', './check.sh'], { JAVA_HOME: fakeJava('jdk17', '17.0.9') })
    assert.equal(bad.code, 0, bad.stderr)
    assert.equal(bad.stdout.trim(), repo)
    assert.match(bad.stderr, /원격 JDK 17\.0\.9 가 설정의 remote\.jdk 21 와 다르다/)
    assert.match(bad.stderr, /안 돼 맥에서 돈다: 원격 준비\(.*JDK/)
    assert.equal(records().at(-1)?.result, 'unavailable')
    assert.deepEqual(leftovers(), [])
  })

  test('JAVA_HOME 이 없으면 PATH 의 java 를 보고, 1.8 형식은 주 버전 8 로 읽는다', async () => {
    setConfig({ remote: { ...REMOTE, jdk: '8' } })
    const remotePath = `${join(fakeJava('jdk8', '1.8.0_392'), 'bin')}:/usr/bin:/bin`
    const got = await slot(['--', './check.sh'], { JAVA_HOME: '', FAKE_REMOTE_PATH: remotePath })
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stdout, /orch-remote-/)
  })

  test('-ea 버전과 앞에 붙은 Picked up 줄을 읽고, PATH 의 java 버전이 다르면 맥에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, jdk: '21' } })
    const ea = await slot(['--', './check.sh'], { JAVA_HOME: fakeJava('jdk21ea', '21-ea', 'Picked up JAVA_TOOL_OPTIONS: -Dx=1') })
    assert.equal(ea.code, 0, ea.stderr)
    assert.match(ea.stdout, /orch-remote-/)
    const remotePath = `${join(fakeJava('jdk11', '11.0.1'), 'bin')}:/usr/bin:/bin`
    const bad = await slot(['--', './check.sh'], { JAVA_HOME: '', FAKE_REMOTE_PATH: remotePath })
    assert.equal(bad.stdout.trim(), repo, bad.stderr)
    assert.match(bad.stderr, /원격 JDK 11\.0\.1 가 설정의 remote\.jdk 21 와 다르다/)
  })

  test('원격에 java 가 없으면 원격 준비 실패로 맥에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, jdk: '21' } })
    mkdirSync(join(tmp, 'empty-jdk'), { recursive: true })
    const got = await slot(['--', './check.sh'], { JAVA_HOME: join(tmp, 'empty-jdk') })
    assert.equal(got.stdout.trim(), repo, got.stderr)
    assert.match(got.stderr, /원격에 java 가 없다\(JAVA_HOME 이나 PATH\)/)
  })

  test('의존성의 Playwright 리비전 폴더가 브라우저 캐시에 있으면 원격에서 돌고, 없으면 내려받지 않고 맥에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, browsers: ['chromium', 'chromium-headless-shell'] } })
    const remotePath = playwrightDeps('1148')
    const cache = join(tmp, 'pw-cache')
    mkdirSync(join(cache, 'chromium-1148'), { recursive: true })
    const missing = await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: remotePath, PLAYWRIGHT_BROWSERS_PATH: cache })
    assert.equal(missing.stdout.trim(), repo, missing.stderr)
    assert.match(missing.stderr, /원격 브라우저 캐시 .* 에 chromium_headless_shell-1148 가 없다/)
    mkdirSync(join(cache, 'chromium_headless_shell-1148'), { recursive: true })
    const ready = await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: remotePath, PLAYWRIGHT_BROWSERS_PATH: cache })
    assert.equal(ready.code, 0, ready.stderr)
    assert.match(ready.stdout, /orch-remote-/)
    assert.deepEqual(leftovers(), [])
  })

  test('PLAYWRIGHT_BROWSERS_PATH 가 없으면 Playwright 의 기본 캐시(Linux 는 XDG_CACHE_HOME, macOS 는 ~/Library/Caches)를 본다', async () => {
    setConfig({ remote: { ...REMOTE, browsers: ['chromium'] } })
    const xdg = join(tmp, 'xdg')
    const cache = process.platform === 'darwin' ? join(tmp, 'home', 'Library', 'Caches', 'ms-playwright') : join(xdg, 'ms-playwright')
    mkdirSync(join(cache, 'chromium-1148'), { recursive: true })
    const got = await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: playwrightDeps('1148'), XDG_CACHE_HOME: xdg })
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stdout, /orch-remote-/)
  })

  test('플랫폼별 revisionOverrides 의 리비전 폴더만 있어도 준비된 것으로 본다', async () => {
    setConfig({ remote: { ...REMOTE, browsers: ['webkit'] } })
    const cache = join(tmp, 'pw-cache')
    mkdirSync(join(cache, 'webkit-2000'), { recursive: true })
    const got = await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: playwrightDeps('1148', { 'ubuntu20.04-x64': '2000' }), PLAYWRIGHT_BROWSERS_PATH: cache })
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stdout, /orch-remote-/)
  })

  test('원격 node 가 돌지 못하면 브라우저 리비전을 읽지 못했다는 이유로 맥에서 돈다', async () => {
    setConfig({ remote: { ...REMOTE, browsers: ['chromium'] } })
    const remotePath = playwrightDeps('1148')
    // 의존성 캐시를 먼저 채운 뒤 node 없는 PATH 로 다시 부른다
    await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: remotePath, PLAYWRIGHT_BROWSERS_PATH: join(tmp, 'none') })
    const got = await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: noNodePath(), PLAYWRIGHT_BROWSERS_PATH: join(tmp, 'none') })
    assert.equal(got.stdout.trim(), repo, got.stderr)
    // PATH 에 node 가 아예 없으면 command -v 검사가, 있어도 돌지 못하면 node -e 가 잡는다. 둘 다 리비전을 읽지 못한다고 낸다
    assert.match(got.stderr, /브라우저 (chromium 의 )?리비전을 읽지 못/)
  })

  test('옛 리비전 폴더만 있거나 의존성에 playwright-core 가 없으면 원격 준비 실패다', async () => {
    setConfig({ remote: { ...REMOTE, browsers: ['chromium'] } })
    const cache = join(tmp, 'pw-cache')
    mkdirSync(join(cache, 'chromium-1000'), { recursive: true })
    const old = await slot(['--', './check.sh'], { FAKE_REMOTE_PATH: playwrightDeps('1148'), PLAYWRIGHT_BROWSERS_PATH: cache })
    assert.equal(old.stdout.trim(), repo, old.stderr)
    assert.match(old.stderr, /chromium-1148 가 없다/)
    rmSync(join(repo, 'package-lock.json'))
    const noDeps = await slot(['--', './check.sh'], { PLAYWRIGHT_BROWSERS_PATH: cache })
    assert.equal(noDeps.stdout.trim(), repo, noDeps.stderr)
    assert.match(noDeps.stderr, /playwright-core 가 없어/)
  })

  test('Gradle 저장소는 빌드 설정 해시별 GRADLE_USER_HOME, 데몬 끔, 검사 TMPDIR 의 JVM 임시 폴더로 돌고, 원격 계정의 gradle.properties 를 링크한다', async () => {
    setConfig({ remote: REMOTE })
    gradleRepo()
    mkdirSync(join(tmp, 'home', '.gradle'), { recursive: true })
    writeFileSync(join(tmp, 'home', '.gradle', 'gradle.properties'), 'repoUser=x\n')
    const got = await slot(['--', './check.sh'], { GRADLE_OPTS: '-Xmx1g', JAVA_TOOL_OPTIONS: '' })
    assert.equal(got.code, 0, got.stderr)
    const hash = gradleHash(repo, packList(repo))
    assert.ok(hash)
    const guh = join(tmp, 'home', '.cache', 'orch-remote', 'gradle', hash)
    assert.match(got.stdout, new RegExp(`GUH=${guh}\n`))
    assert.match(got.stdout, /GOPTS=-Xmx1g -Dorg\.gradle\.daemon=false\n/)
    const tmpLine = got.stdout.match(/TMP=(.*)\n/)?.[1] ?? ''
    assert.match(tmpLine, /orch-remote-/)
    assert.match(got.stdout, new RegExp(`JTO=-Djava\\.io\\.tmpdir=${tmpLine}\n`))
    assert.match(got.stdout, /linked/)
    assert.ok(existsSync(join(guh, '.orch-last-used')), '사용 표시를 남긴다')
    assert.deepEqual(leftovers(), [], '보낸 작업 폴더는 지운다')
  })

  test('사용 표시가 14일 지난 Gradle 캐시는 Gradle 저장소가 아닌 검사도 준비 맨 앞에서 지우고, 13일 된 것과 표시 없는 폴더는 남긴다', async () => {
    setConfig({ remote: REMOTE })
    const root = join(tmp, 'home', '.cache', 'orch-remote', 'gradle')
    const ages: Record<string, number> = { old: 14 * 24 + 1, recent: 13 * 24 }
    for (const name of ['old', 'recent', 'nomark']) mkdirSync(join(root, name), { recursive: true })
    for (const [name, hours] of Object.entries(ages)) {
      writeFileSync(join(root, name, '.orch-last-used'), '')
      const at = new Date(Date.now() - hours * 3600 * 1000)
      utimesSync(join(root, name, '.orch-last-used'), at, at)
    }
    const got = await slot(['--', './check.sh'])
    assert.equal(got.code, 0, got.stderr)
    assert.match(got.stdout, /orch-remote-/)
    assert.equal(existsSync(join(root, 'old')), false)
    assert.ok(existsSync(join(root, 'recent')))
    assert.ok(existsSync(join(root, 'nomark')))
  })

  test('gradleHash 는 gradlew 가 없으면 null 이고, 빌드 설정이 바뀔 때만 바뀐다', () => {
    const files = ['gradlew', 'build.gradle', 'app/build.gradle.kts', 'gradle.properties', 'gradle/libs.versions.toml', 'gradle/wrapper/gradle-wrapper.properties', 'src/Main.java']
    for (const name of files) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), `${name}\n`)
    }
    assert.equal(
      gradleHash(
        repo,
        files.filter((name) => name !== 'gradlew'),
      ),
      null,
    )
    const first = gradleHash(repo, files)
    writeFileSync(join(repo, 'src/Main.java'), 'changed\n')
    assert.equal(gradleHash(repo, files), first, '소스 변경은 해시를 바꾸지 않는다')
    for (const name of files.slice(1, -1)) {
      const before = gradleHash(repo, files)
      writeFileSync(join(repo, name), 'changed\n')
      assert.notEqual(gradleHash(repo, files), before, `${name} 변경은 해시를 바꾼다`)
    }
  })

  test('jdk, browsers, Gradle 이 없으면 원격 셸에 그 준비를 넣지 않는다', () => {
    const body = remoteScript(['x'], 'abc', { lockHash: null })
    assert.doesNotMatch(body, /java|GRADLE_USER_HOME|playwright/)
    assert.match(body, /orch-remote\/gradle" -mindepth 2/, 'Gradle 저장소가 아니어도 오래된 캐시는 지운다')
    const full = remoteScript(['x'], 'abc', { lockHash: 'f', jdk: '21', browsers: ['chromium'], gradleHash: 'h1' })
    assert.match(full, /\.cache\/orch-remote\/gradle"\ng="\$gu\/h1"/)
    assert.match(full, /-mtime \+13 /)
    assert.ok(full.indexOf('.orch-last-used -mtime') < full.indexOf('npm ci'), '오래된 캐시 지우기는 준비 맨 앞에 둔다')
    assert.ok(full.indexOf('playwright-core') < full.indexOf('orch-remote: %s start'), '준비는 시작 표시 앞에 둔다')
  })
})
