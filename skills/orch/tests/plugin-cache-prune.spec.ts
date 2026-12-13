// 플러그인 자동 갱신 뒤 옛 버전 폴더 정리. 임시 설정 폴더의 캐시만 쓰고, ps 와 갱신 명령은 가짜다.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneOldVersions } from '../../machine-cleanup/scripts/delete_plugin_cache.ts'
import { parseEtime, sessionStarts } from '../../machine-cleanup/scripts/lib/plugin_cache.ts'
import { updatePlugins, updateSummary, type Prune } from '../scripts/loop/plugin-auto-update.ts'

const SHA = 'a'.repeat(40)

function fixture(t: { after: (fn: () => void) => void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-cache-prune-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'claude')
  const stateDir = join(root, 'state')
  const plugins = join(home, 'plugins')
  const cache = join(plugins, 'cache', 'fos-skills', 'fos-skills')
  mkdirSync(stateDir, { recursive: true })
  // 버전 폴더 하나. 크기는 bytes 다
  const version = (name: string, bytes = 100) => {
    mkdirSync(join(cache, name, '.claude-plugin'), { recursive: true })
    writeFileSync(join(cache, name, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: name }))
    writeFileSync(join(cache, name, 'file.bin'), 'x'.repeat(bytes))
    return join(cache, name)
  }
  const record = (name: string) => writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({
    version: 2, plugins: { 'fos-skills@fos-skills': [{ scope: 'user', version: name, installPath: join(cache, name) }] },
  }))
  // 갱신 명령은 설치 기록을 main 버전으로 바꾸고 그 폴더를 만든다
  const exec = (main: string) => async (argv: string[]) => {
    if (argv[0] === 'git') return { code: 0, stdout: `${SHA}\trefs/heads/main\n`, stderr: '', timedOut: false }
    if (argv[0] === 'curl') return { code: 0, stdout: JSON.stringify({ version: main }), stderr: '', timedOut: false }
    if (argv[2] === 'update' && argv[1] === 'plugin') { version(main); record(main) }
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  // 실제 판정을 쓰되 이 맥의 설치 기록과 ps 대신 임시 설정 폴더와 가짜 ps 를 본다
  // sessions 는 실행 중인 Claude 세션의 시작 시각(초)이다. 기본은 세션 없음
  const prune = (ps: () => string, sessions: () => number[]): Prune => dirs => pruneOldVersions(dirs, { marketplace: 'fos-skills', plugin: 'fos-skills', allRoots: dirs, readPs: ps, sessions })
  const run = (main: string, ps: () => string, custom?: Prune, sessions: () => number[] = () => []) => updatePlugins({
    home, profiles: join(root, 'profiles'), stateDir, repository: 'https://github.com/jon890/fos-skills', exec: exec(main), now: 1000, prune: custom ?? prune(ps, sessions),
  })
  const recorded = () => JSON.parse(readFileSync(join(plugins, 'installed_plugins.json'), 'utf8')).plugins['fos-skills@fos-skills'][0].version
  return { cache, version, record, run, recorded }
}

test('갱신 뒤 설치 기록의 새 버전과 실행 중 프로세스가 쓰는 버전은 남고, 나머지 옛 버전 폴더만 지운다', async t => {
  const f = fixture(t)
  const kept = f.version('1.0.0')
  const running = f.version('1.1.0')
  const old = [f.version('0.9.0', 300), f.version('0.8.0', 700)]
  f.record('1.0.0')
  const report = await f.run('1.2.0', () => `  501 node ${running}/hooks/run.js\n`)
  assert.deepEqual(report?.results.map(row => row.result), ['success'])
  assert.ok(existsSync(join(f.cache, '1.2.0')), '설치 기록이 가리키는 새 버전은 남아야 한다')
  assert.ok(existsSync(running), '실행 중 프로세스가 쓰는 버전은 남아야 한다')
  assert.ok(!existsSync(kept), '갱신 전 설치 버전은 이제 기록에 없어 지워져야 한다')
  for (const dir of old) assert.ok(!existsSync(dir), `${dir} 는 지워져야 한다`)
  // 지운 세 폴더의 file.bin(100 + 300 + 700)과 plugin.json 세 개
  assert.deepEqual(report?.prune, { removed: 3, bytes: 1100 + 3 * '{"version":"0.9.0"}'.length, failed: 0 })
  assert.match(updateSummary(report!), /\n옛 버전 폴더 3개 1\.\dKB 지움$/)
})

test('ps 로 실행 중 프로세스를 확인하지 못하면 아무것도 지우지 않고, 갱신 결과는 성공 그대로다', async t => {
  const f = fixture(t)
  const dirs = [f.version('1.0.0'), f.version('0.9.0')]
  f.record('1.0.0')
  const report = await f.run('1.2.0', () => { throw new Error('ps 를 실행하지 못했다: 종료 코드 1') })
  assert.deepEqual(report?.results.map(row => row.result), ['success'])
  for (const dir of dirs) assert.ok(existsSync(dir), `${dir} 는 남아야 한다`)
  assert.deepEqual(report?.prune, { error: 'ps 를 실행하지 못했다: 종료 코드 1' })
  assert.match(updateSummary(report!), /\n옛 버전 폴더 정리 안 함: ps 를 실행하지 못했다/)
})

test('갱신하지 않은 설정 폴더(이미 최신)는 정리하지 않고 알림 줄도 내지 않는다', async t => {
  const f = fixture(t)
  const old = f.version('0.9.0')
  f.version('1.2.0')
  f.record('1.2.0')
  let called = false
  const report = await f.run('1.2.0', () => { called = true; return '' })
  assert.deepEqual(report?.results.map(row => row.result), ['skipped'])
  assert.equal(called, false)
  assert.ok(existsSync(old))
  assert.equal(report?.prune, undefined)
  assert.ok(!updateSummary(report!).includes('옛 버전 폴더'))
})

test('정리 판정이 던져도 갱신 결과와 설치 기록은 바뀌지 않는다', async t => {
  const f = fixture(t)
  const dir = f.version('1.0.0')
  f.record('1.0.0')
  const report = await f.run('1.2.0', () => '', () => { throw new Error('판정 실패\n둘째 줄') })
  assert.deepEqual(report?.results.map(row => row.result), ['success'])
  assert.deepEqual(report?.prune, { error: '판정 실패' })
  assert.equal(f.recorded(), '1.2.0')
  assert.ok(existsSync(dir))
})

test('갱신 전에 뜬 Claude 세션이 있으면 그 세션이 읽고 있을 수 있는 옛 버전은 남기고, 세션보다 먼저 밀려난 버전만 지운다', async t => {
  const f = fixture(t)
  const oldest = f.version('0.8.0')
  await new Promise(resolve => setTimeout(resolve, 20))
  const middle = f.version('0.9.0')
  // 세션은 0.9.0 설치 뒤, 1.0.0 설치 전에 떴다. 그 세션은 0.9.0 을 읽고 있을 수 있다
  const started = Date.now() / 1000 + 0.005
  await new Promise(resolve => setTimeout(resolve, 20))
  const current = f.version('1.0.0')
  f.record('1.0.0')
  const report = await f.run('1.2.0', () => '', undefined, () => [started])
  assert.deepEqual(report?.results.map(row => row.result), ['success'])
  assert.ok(!existsSync(oldest), '세션이 뜨기 전에 이미 0.9.0 으로 밀려난 0.8.0 은 지워야 한다')
  assert.ok(existsSync(middle), '세션이 읽고 있을 수 있는 0.9.0 은 남아야 한다')
  assert.ok(existsSync(current), '세션보다 늦게 설치된 1.0.0 도 그 세션 시점의 다음 버전이 없어 남는다')
  assert.equal((report?.prune as { removed: number }).removed, 1)
})

test('Claude 세션의 시작 시각을 읽지 못하면 아무것도 지우지 않는다', async t => {
  const f = fixture(t)
  const dirs = [f.version('1.0.0'), f.version('0.9.0')]
  f.record('1.0.0')
  const report = await f.run('1.2.0', () => '', undefined, () => { throw new Error('ps 로 Claude 세션을 읽지 못했다: 종료 코드 1') })
  assert.deepEqual(report?.results.map(row => row.result), ['success'])
  for (const dir of dirs) assert.ok(existsSync(dir), `${dir} 는 남아야 한다`)
  assert.deepEqual(report?.prune, { error: 'ps 로 Claude 세션을 읽지 못했다: 종료 코드 1' })
})

test('ps 의 경과 시간과 실행 파일 이름으로 Claude 세션만 골라 시작 시각을 낸다', () => {
  assert.equal(parseEtime('05'), null)
  assert.equal(parseEtime('01:05'), 65)
  assert.equal(parseEtime('02:01:05'), 7265)
  assert.equal(parseEtime('3-02:01:05'), 3 * 86400 + 7265)
  const ps = ['  10      01:00 /opt/bin/claude', '  11      02:00 claude', '  12      03:00 /usr/bin/node', '  13      04:00 claude-helper'].join('\n')
  assert.deepEqual(sessionStarts(ps, 1000), [940, 880])
  assert.throws(() => sessionStarts('  14  ??? claude', 1000), /경과 시간을 읽지 못했다/)
})
