// 실제 부모·자식과 임시 설치 캐시로 잠금 인계를 본다. 사용자 프로필과 실제 상주 루프는 건드리지 않는다.
// 시간은 대부분 실제 틱 자식을 띄우는 데 든다. 장면마다 임시 폴더와 ORCH_DIR 이 따로라 테스트를 둘씩 함께 돌린다.
// 테스트 프로세스의 ORCH_DIR 은 바꾸지 않는다. 함께 도는 장면이 덮어쓰기 때문이다. 이 파일에서 그 값을 읽는 호출은 장면의 withOrch 로 감싼다.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { fakeBin } from '../../tests/fixtures/fake-bin.ts'
import { alive } from '../lib/process.ts'
import { loopStatus } from '../lib/coordinator/loop.ts'

const REPO = fileURLToPath(new URL('../../../../', import.meta.url))
const ORCH_TESTS = join(REPO, 'skills/orch/tests')
const entry = (bundle: string) => join(bundle, 'skills/orch/scripts/loop/orch-loop.ts')

// 테스트 프로세스가 t.after 없이 끝나도(실행기의 시간 초과, KILL) 장면의 프로세스를 남기지 않는 감시 프로세스.
// 루프와 넘겨받은 루프는 분리해 띄워(detached) 테스트 프로세스와 함께 죽지 않는다. 테스트 프로세스가 사라지면
// 명령줄에 root 가 든 프로세스를 모두 KILL 하고 root 를 지운다(TESTKIT_KEEP=1 이면 남긴다). root 가 먼저 사라지면(정상 정리) 그냥 끝난다
const GUARD = `
const { spawnSync } = require('node:child_process')
const { existsSync, rmSync } = require('node:fs')
const [owner, root] = process.argv.slice(1)
const sweep = () => {
  for (const line of spawnSync('/bin/ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\\n')) {
    const pid = Number(/^\\s*(\\d+)/.exec(line)?.[1])
    if (pid > 0 && pid !== process.pid && line.includes(root)) { try { process.kill(pid, 'SIGKILL') } catch {} }
  }
}
setInterval(() => {
  if (!existsSync(root)) process.exit(0)
  try { process.kill(Number(owner), 0) } catch {
    sweep()
    // TESTKIT_KEEP=1 이면 testkit 처럼 폴더를 남긴다(modules/testkit/temp.ts). 프로세스만 끈다
    if (process.env.TESTKIT_KEEP !== '1') rmSync(root, { recursive: true, force: true })
    process.exit(0)
  }
}, 1000)
`

function guard(root: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', GUARD, String(process.pid), root], { detached: true, stdio: 'ignore' })
  child.unref()
  return child
}

async function scene(t: TestContext) {
  const root = tempDir('loop-handover-')
  const repo = join(root, 'repo')
  const orch = join(root, 'orch')
  const cfg = join(root, 'cfg with space')
  const bundles = ['1.0.0', '2.0.0'].map((v) => join(cfg, 'plugins/cache/fos-skills/fos-skills', v))
  mkdirSync(repo)
  mkdirSync(orch)
  for (const bundle of bundles) {
    mkdirSync(join(bundle, 'skills'), { recursive: true })
    // 루프는 orch 의 tests 폴더를 읽지 않는다. 복사량을 절반 가까이 줄인다
    cpSync(join(REPO, 'skills/orch'), join(bundle, 'skills/orch'), { recursive: true, filter: (source) => source !== ORCH_TESTS })
    cpSync(join(REPO, 'extensions/work-board'), join(bundle, 'extensions/work-board'), { recursive: true })
    cpSync(join(REPO, 'modules'), join(bundle, 'modules'), { recursive: true })
    cpSync(join(REPO, '.claude-plugin'), join(bundle, '.claude-plugin'), { recursive: true })
    const file = join(bundle, '.claude-plugin/plugin.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), version: basename(bundle) }))
    symlinkSync(join(REPO, 'node_modules'), join(bundle, 'node_modules'), 'dir')
  }
  const install = (bundle: string) => writeFileSync(join(cfg, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'fos-skills@fos-skills': [{ scope: 'user', installPath: bundle }] } }))
  install(bundles[0])
  writeFileSync(join(orch, 'config.json'), JSON.stringify({ pipeline: { tick_sec: 0.3 }, plugin: { auto_update: false } }))
  const reply = (data: unknown) => JSON.stringify({ ok: true, result: data })
  const orca = fakeBin(root, 'orca', [
    { args: ['send'], stdout: reply({ message: { id: 'n' } }) },
    { args: ['worker-list'], stdout: reply({ workers: [], page: {} }) },
    { args: ['task-list'], stdout: reply({ tasks: [] }) },
    // --stop 의 Run 대조(orch-loop.ts 머리 주석의 --stop)에서 부른 세션은 r1 에 묶였다
    { args: ['run-current'], stdout: reply({ run: { id: 'r1' } }) },
    { stdout: reply({ messages: [] }) },
  ])
  // 복사한 묶음의 루프는 메모리 모델이 닿지 않는 다른 프로세스다. gh 는 없는 경로로 둬 GitHub 조회는 실패하고, 이 테스트가 보는 잠금 인계만 돈다
  const gh = { path: join(root, 'no-gh') }
  const ps = fakeBin(root, 'ps', [{ stdout: '' }])
  const noop = join(root, 'noop.ts')
  writeFileSync(noop, '')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCH_DIR: orch,
    CLAUDE_CONFIG_DIR: cfg,
    ORCH_MACHINE_DIR: join(root, 'machine'),
    CODEX_BIN: join(root, 'no-codex'),
    ORCH_PLUGIN_UPDATE_HOME: join(root, 'claude'),
    ORCA_CLAUDE_PROFILES: join(root, 'profiles'),
    ORCH_PLUGIN_UPDATE_STATE_DIR: join(root, 'plugin-update-state'),
    ORCA: orca.path,
    GH: gh.path,
    PS: ps.path,
    CLEANUP_SWEEP: noop,
    BOARD_SYNC: noop,
    ORCH_LOOP_ALIVE_SEC: '1',
    ORCH_LOOP_BOUND: '{"run":null}',
    GIT_CEILING_DIRECTORIES: root,
  }
  delete env.NODE_OPTIONS
  delete env.ORCH_LOOP_HANDOVER
  // 테스트 프로세스에서 ORCH_DIR 을 읽는 호출(loopStatus)만 이 장면의 값으로 잠깐 바꿔 부른다. 동기 호출이라 함께 도는 장면과 섞이지 않는다
  const withOrch = <T>(read: () => T): T => {
    const previous = process.env.ORCH_DIR
    process.env.ORCH_DIR = orch
    try {
      return read()
    } finally {
      if (previous === undefined) delete process.env.ORCH_DIR
      else process.env.ORCH_DIR = previous
    }
  }
  const children: ChildProcess[] = []
  const stateFile = join(orch, 'state/loop.json')
  const logFile = join(orch, 'state/loop.log')
  const text = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
  const state = () => (text(stateFile) ? JSON.parse(text(stateFile)) : null)
  const log = () => text(logFile)
  const lock = () => Number(text(join(orch, 'state/loop.lock')))
  const foregrounds = () =>
    spawnSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' })
      .stdout.split('\n')
      .filter((line) => line.includes(root) && line.includes('orch-loop.ts') && line.includes('--foreground'))
  const wait = async (predicate: () => boolean, message = '기대한 상태가 오지 않았다') => {
    const until = Date.now() + 40_000
    while (!predicate()) {
      assert.ok(Date.now() < until, `${message}\n${log()}`)
      await sleep(50)
    }
  }
  // 이 장면이 띄운 프로세스 전부(루프, 넘겨받은 루프, 틱 자식과 그 그룹). 명령줄에 장면의 임시 폴더가 들어 있다.
  // 틱 자식은 루프와 다른 프로세스 그룹이라, 루프를 KILL 로 끝내면 틱이 부모 PID 1 로 남는다(2026-12-14 22시간 남은 일)
  const sentinel = guard(root)
  const owned = () =>
    spawnSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8' })
      .stdout.split('\n')
      .filter((line) => line.includes(root))
      .map((line) => Number(/^\s*(\d+)/.exec(line)?.[1]))
      .filter((pid) => pid > 0 && pid !== sentinel.pid)
  t.after(async () => {
    // 루프에 먼저 TERM 을 보내 틱 자식을 스스로 끝내게 하고, 유예 뒤 남은 것을 모두 KILL 한다
    for (const row of foregrounds()) {
      const pid = Number(/^\s*(\d+)/.exec(row)?.[1])
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          /* 끝났다 */
        }
      }
    }
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const until = Date.now() + 7000
    while (owned().length && Date.now() < until) await sleep(100)
    for (const pid of owned()) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* 끝났다 */
      }
    }
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    while (owned().length && Date.now() < until + 3000) await sleep(100)
    assert.deepEqual(owned(), [], '장면이 띄운 프로세스가 남았다')
    // 감시 프로세스는 끄지 않는다. 파일 끝에 root 가 지워지면 스스로 끝나고, 그 전에 테스트 프로세스가 죽으면 root 를 지운다
  })
  const start = async () => {
    const child = spawn(process.execPath, [entry(bundles[0]), '--repo', repo, '--run', 'r1', '--foreground'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let output = ''
    child.stderr?.on('data', (chunk) => {
      output += String(chunk)
    })
    children.push(child)
    await wait(() => {
      assert.equal(child.exitCode, null, output)
      return state()?.ticks >= 2
    }, '옛 루프가 두 틱을 끝내지 못했다')
    const runFile = join(orch, 'state/loop-runs/r2.json')
    writeFileSync(runFile, JSON.stringify({ run: 'r2', specs_dir: null, registered_at: new Date().toISOString(), coordinator_terminal: null }))
    return child
  }
  const finish = () => {
    const child = spawn('sleep', ['60'])
    children.push(child)
    const file = join(orch, 'queue/finish-9.pid')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, String(child.pid))
    return child
  }
  const notices = (kind: string) => orca.calls().filter((c) => c.argv.includes('send') && c.argv[c.argv.indexOf('--subject') + 1]?.startsWith(`${kind} `))
  // DIGEST 로 모은 알림(lib/coordinator/notice-digest.ts). 주기 전이라 아직 보내지 않은 것이다
  const digested = (run: string, kind: string): { kind: string; text: string }[] => {
    const file = join(orch, 'state/notice-digest', `${run}.json`)
    if (!existsSync(file)) return []
    return (JSON.parse(readFileSync(file, 'utf8')).items as { kind: string; text: string }[]).filter((item) => item.kind === kind)
  }
  const cli = (args: string[]) => spawnSync(process.execPath, [entry(bundles[0]), '--repo', repo, ...args], { env, encoding: 'utf8' })
  // stop 을 동기로 기다리면 이 테스트가 띄운 옛 자식의 종료 회수가 막혀 zombie 를 살아 있다고 읽는다.
  const cliAsync = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [entry(bundles[0]), '--repo', repo, ...args], { env })
      children.push(child)
      let stdout = '',
        stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
      })
      child.on('error', reject)
      child.on('close', (status) => resolve({ status, stdout, stderr }))
    })
  return { root, repo, orch, bundles, env, install, start, finish, wait, state, log, lock, foregrounds, notices, digested, cli, cliAsync, withOrch }
}

describe('루프 넘기기', { concurrency: 2 }, () => {
  test('넘기기는 Run 전부와 명의를 보존하고 새 상태를 쓴 뒤 옛 루프를 끝낸다', { timeout: 90_000 }, async (t) => {
    const s = await scene(t)
    const file = entry(s.bundles[1])
    writeFileSync(file, 'await new Promise(resolve => setTimeout(resolve, 2000))\n' + readFileSync(file, 'utf8'))
    const old = await s.start()
    const live: boolean[] = []
    const during: boolean[] = []
    const monitor = setInterval(() => {
      const value = s.withOrch(() => loopStatus(s.repo, Date.now()).alive)
      live.push(value)
      if (s.lock() > 0 && s.lock() !== old.pid && s.state()?.pid === old.pid) during.push(value)
    }, 20)
    t.after(() => clearInterval(monitor))
    s.install(s.bundles[1])
    await s.wait(() => s.log().includes('LOOP-HANDOVER') && !alive(old.pid!))
    assert.equal(s.state().bundle_version, '2.0.0')
    assert.notEqual(s.state().pid, old.pid)
    assert.equal(s.state().bound_run, null)
    assert.deepEqual(s.state().runs, ['r1', 'r2'])
    assert.equal(s.foregrounds().length, 1)
    assert.ok(live.length > 0)
    assert.ok(live.every(Boolean), '넘기는 동안 죽은 루프로 보였다')
    assert.ok(during.length >= 2, '새 루프의 시작을 기다리는 동안 생존을 반복 확인해야 한다')
    assert.ok(during.every(Boolean))
    assert.equal(s.notices('LOOP-DEAD').length, 0, '넘기는 동안 LOOP-DEAD 를 보내지 않는다')
    clearInterval(monitor)
    const status = s.cli(['--status'])
    assert.equal(status.status, 0, status.stderr)
    assert.match(status.stdout, / bundle=2\.0\.0$/m)
    assert.equal(
      s
        .log()
        .split('\n')
        .filter((line) => line.startsWith('LOOP-STALE ')).length,
      1,
    )
    assert.equal(
      s
        .log()
        .split('\n')
        .filter((line) => line.startsWith('LOOP-HANDOVER ')).length,
      1,
    )
    assert.equal(s.notices('LOOP-UPDATED').length, 0, 'LOOP-UPDATED 는 코디네이터를 깨우지 않고 DIGEST 로 모은다')
    for (const run of ['r1', 'r2']) {
      const items = s.digested(run, 'LOOP-UPDATED')
      assert.equal(items.length, 1, `${run} 에 LOOP-UPDATED 를 한 번 모은다`)
      assert.match(items[0].text, /repo 루프: 1\.0\.0 → 2\.0\.0/)
    }
    await s.wait(() => s.state()?.ticks >= 1)
    assert.ok(!s.log().includes('STALE-BUNDLE '))
    assert.equal(existsSync(join(s.orch, 'state/handover.err')), false)
  })

  test('기다림 동안 경고를 쌓지 않고 마무리가 끝난 다음 틱 뒤 넘긴다', { timeout: 90_000 }, async (t) => {
    const s = await scene(t)
    await s.start()
    const finishing = s.finish()
    s.install(s.bundles[1])
    await s.wait(() => s.log().includes('LOOP-STALE-WAIT 마무리 PR 9'))
    const ticks = s.state().ticks
    await s.wait(() => s.state()?.ticks >= ticks + 2)
    assert.equal(s.state().bundle_version, '1.0.0')
    assert.equal(
      s
        .log()
        .split('\n')
        .filter((line) => line.startsWith('LOOP-STALE ')).length,
      1,
    )
    assert.equal(
      s
        .log()
        .split('\n')
        .filter((line) => line.startsWith('LOOP-STALE-WAIT ')).length,
      1,
    )
    assert.ok(!s.log().includes('STALE-BUNDLE '))
    assert.ok(alive(finishing.pid!))
    finishing.kill('SIGTERM')
    await s.wait(() => s.log().includes('LOOP-HANDOVER'))
    assert.equal(s.state().bundle_version, '2.0.0')
  })

  test('설정 오류인 틱은 마무리를 끊지 않고 바로 넘긴다', { timeout: 90_000 }, async (t) => {
    const s = await scene(t)
    const marker = join(s.root, 'bad-config')
    const oldEntry = entry(s.bundles[0])
    writeFileSync(
      oldEntry,
      `if (process.argv.includes('--tick') && (await import('node:fs')).existsSync(${JSON.stringify(marker)})) { process.stderr.write('orch-loop: 모르는 절이 있다: adr\\n'); process.exit(2) }\n` +
        readFileSync(oldEntry, 'utf8'),
    )
    await s.start()
    const finishing = s.finish()
    writeFileSync(marker, '')
    s.install(s.bundles[1])
    await s.wait(() => s.log().includes('LOOP-HANDOVER'))
    assert.ok(!s.log().includes('LOOP-STALE-WAIT'))
    assert.ok(s.log().includes('WATCH-ERROR tick: 종료 코드 2: orch-loop: 모르는 절이 있다: adr'))
    await s.wait(() => s.state()?.bundle_version === '2.0.0' && s.state()?.last_tick !== null)
    assert.ok(alive(finishing.pid!))
  })

  test('실패하면 잠금을 되찾고 Run 마다 한 번 알린 뒤 같은 진입점은 다시 시도하지 않는다', { timeout: 90_000 }, async (t) => {
    const s = await scene(t)
    writeFileSync(entry(s.bundles[1]), 'process.exit(1)\n')
    const old = await s.start()
    s.install(s.bundles[1])
    await s.wait(() => s.notices('LOOP-UPDATE-FAIL').length === 2)
    assert.equal(s.lock(), old.pid)
    assert.equal(s.state().pid, old.pid)
    assert.ok(alive(old.pid!))
    const ticks = s.state().ticks
    await s.wait(() => s.state()?.ticks >= ticks + 3)
    assert.equal(s.notices('LOOP-UPDATE-FAIL').length, 2)
    assert.equal(
      s
        .log()
        .split('\n')
        .filter((line) => line.startsWith('LOOP-UPDATE-FAIL ')).length,
      1,
    )
    for (const call of s.notices('LOOP-UPDATE-FAIL')) assert.match(call.argv[call.argv.indexOf('--body') + 1], /종료 코드 1/)
    assert.equal(s.foregrounds().length, 1)
  })

  test('넘기기가 실패하면 stderr 마지막 줄을 알림과 로그에 붙인다', { timeout: 90_000 }, async (t) => {
    const s = await scene(t)
    writeFileSync(entry(s.bundles[1]), "process.stderr.write('앞줄\\norch-loop: 지운 절이 있다\\n(node:9) Warning: skip\\n    at ignored\\n', () => process.exit(2))\n")
    const old = await s.start()
    s.install(s.bundles[1])
    await s.wait(() => s.notices('LOOP-UPDATE-FAIL').length === 2)
    assert.equal(s.lock(), old.pid)
    assert.ok(alive(old.pid!))
    for (const call of s.notices('LOOP-UPDATE-FAIL')) {
      const body = call.argv[call.argv.indexOf('--body') + 1]
      assert.match(body, /종료 코드 2: orch-loop: 지운 절이 있다/)
      assert.equal(body.includes('앞줄'), false)
      assert.equal(body.includes('at ignored'), false)
      assert.equal(body.includes('Warning: skip'), false)
    }
    assert.match(s.log(), /LOOP-UPDATE-FAIL .*종료 코드 2: orch-loop: 지운 절이 있다/)
    assert.equal(existsSync(join(s.orch, 'state/handover.err')), false)
  })

  test('넘기는 사이 stop 은 옛 루프와 새 루프를 모두 끝낸다', { timeout: 90_000 }, async (t) => {
    const s = await scene(t)
    const file = entry(s.bundles[1])
    writeFileSync(file, 'await new Promise(resolve => setTimeout(resolve, 2000))\n' + readFileSync(file, 'utf8'))
    const old = await s.start()
    s.install(s.bundles[1])
    await s.wait(() => s.lock() > 0 && s.lock() !== old.pid)
    const stopped = await s.cliAsync(['--stop', '--all', '--force'])
    assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr)
    assert.match(stopped.stdout, /LOOP-STOPPED/)
    await s.wait(() => s.foregrounds().length === 0, '넘겨받는 루프가 남았다')
  })

  test('넘기는 사이 뺀 Run 은 새 루프가 다시 등록하지 않는다', { timeout: 90_000 }, async (t) => {
    const s = await scene(t)
    const file = entry(s.bundles[1])
    writeFileSync(file, 'await new Promise(resolve => setTimeout(resolve, 2000))\n' + readFileSync(file, 'utf8'))
    const old = await s.start()
    s.install(s.bundles[1])
    await s.wait(() => s.lock() > 0 && s.lock() !== old.pid)
    const left = await s.cliAsync(['--stop', '--run', 'r1'])
    assert.equal(left.status, 0, left.stdout + left.stderr)
    assert.match(left.stdout, /LOOP-LEFT/)
    await s.wait(() => s.log().includes('LOOP-HANDOVER'))
    assert.deepEqual(s.state().runs, ['r2'])
    assert.ok(!existsSync(join(s.orch, 'state/loop-runs/r1.json')))
  })

  for (const mode of ['진입점이 없다', '시작 대기 한도를 넘겼다']) {
    test(`${mode}: 새 루프를 남기지 않고 옛 루프가 계속 돈다`, { timeout: 90_000 }, async (t) => {
      const s = await scene(t)
      if (mode === '진입점이 없다') unlinkSync(entry(s.bundles[1]))
      else {
        s.env.ORCH_LOOP_START_WAIT_SEC = '0.3'
        writeFileSync(entry(s.bundles[1]), 'await new Promise(resolve => setTimeout(resolve, 10000))\n')
      }
      const old = await s.start()
      s.install(s.bundles[1])
      await s.wait(() => s.notices('LOOP-UPDATE-FAIL').length === 2)
      assert.equal(s.lock(), old.pid)
      assert.equal(s.state().pid, old.pid)
      const body = s.notices('LOOP-UPDATE-FAIL')[0].argv
      assert.match(body[body.indexOf('--body') + 1], mode === '진입점이 없다' ? /진입점이 없다/ : /0\.3초 안에 loop.json 을 쓰지 않았다/)
      assert.equal(s.foregrounds().length, 1)
    })
  }
})
