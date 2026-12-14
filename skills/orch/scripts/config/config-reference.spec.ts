// 설정 참고 파일(<orch 루트>/config.reference.jsonc)의 생성과 갱신을 임시 저장소로 본다.
// 최초 생성, 같은 번들의 재호출, 번들이 바뀐 뒤 갱신, 워크트리와 ORCH_DIR, 쓰기 실패 뒤 재시도, Git 제외, 사용자 파일 보존,
// 진입점이 루트 없는 저장소와 --machine 호출에서 파일을 만들지 않는 것을 확인한다.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { activeKeys } from '../core/config-schema.ts'
import { parseReference, refreshReference, renderReference } from '../lib/setup/config-reference.ts'
import { readStamp, referenceStamp, refreshInChild, RETRY_MS } from '../lib/config-reference-stamp.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'

const SCRIPTS = fileURLToPath(new URL('..', import.meta.url))
const BIN = fileURLToPath(new URL('../../bin/orch.ts', import.meta.url))
const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function gitRepo(orch = true): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'config-reference-')))
  cleanup.push(dir)
  const env = { ...process.env, ...GIT_ISOLATION }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir, env })
  if (orch) mkdirSync(join(dir, '.orch'))
  return dir
}

// 지문만 바꿀 수 있는 가짜 번들. 렌더링은 실제 검사표를 쓴다
function fakeBundle(version: string): string {
  const bundle = realpathSync(mkdtempSync(join(tmpdir(), 'config-reference-bundle-')))
  cleanup.push(bundle)
  const scripts = join(bundle, 'skills', 'orch', 'scripts')
  mkdirSync(join(scripts, 'core'), { recursive: true })
  mkdirSync(join(scripts, 'lib', 'setup'), { recursive: true })
  writeFileSync(join(scripts, 'core', 'a.ts'), 'export {}\n')
  writeFileSync(join(scripts, 'lib', 'setup', 'config-reference.ts'), 'export {}\n')
  mkdirSync(join(bundle, '.claude-plugin'))
  writeFileSync(join(bundle, '.claude-plugin', 'plugin.json'), JSON.stringify({ version }))
  return scripts
}

const reference = (repo: string) => join(repo, '.orch', 'config.reference.jsonc')
const status = (repo: string) => execFileSync('git', ['status', '--porcelain', '--ignored=no'], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...GIT_ISOLATION } })

test('참고 파일이 없으면 활성 키의 기본값으로 만들고 Git 변경에 나타나지 않는다', () => {
  const repo = gitRepo()
  const result = refreshReference(repo, { scriptsDir: SCRIPTS })
  assert.equal(result.status, 'written')
  const text = readFileSync(reference(repo), 'utf8')
  const parsed = parseReference(text) as Record<string, Record<string, unknown>>
  for (const { section, key, doc } of activeKeys()) {
    if (doc.default.kind === 'value') assert.deepEqual(parsed[section][key], doc.default.value, `${section}.${key}`)
    else {
      assert.ok(!(key in (parsed[section] ?? {})), `${section}.${key} 는 주석이어야 한다`)
      assert.ok(text.includes(`// ${JSON.stringify(key)}: 기본값 `), `${section}.${key} 의 주석 줄이 없다`)
    }
  }
  assert.equal(parsed.issues.scope, 'feature')
  assert.ok(!text.includes('"skipped_is_missing"'), '옛 설정은 넣지 않는다')
  assert.equal(status(repo), '', 'git status 에 참고 파일이나 .orch 가 나타나면 안 된다')
})

test('같은 번들로 다시 부르면 파일을 다시 쓰지 않는다', () => {
  const repo = gitRepo()
  refreshReference(repo, { scriptsDir: SCRIPTS })
  const before = statSync(reference(repo)).mtimeMs
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS }).status, 'unchanged')
  assert.equal(statSync(reference(repo)).mtimeMs, before)
})

test('번들 지문이 바뀌면 새 지문으로 다시 쓴다', () => {
  const repo = gitRepo()
  const old = fakeBundle('1.0.0')
  assert.equal(refreshReference(repo, { scriptsDir: old }).status, 'written')
  assert.equal(refreshReference(repo, { scriptsDir: old }).status, 'unchanged')
  const before = referenceStamp(old).stamp
  writeFileSync(join(old, 'core', 'a.ts'), 'export const DEFAULT = 2\n')
  assert.notEqual(referenceStamp(old).stamp, before, '같은 버전이어도 core 파일이 바뀌면 지문이 바뀐다')
  const next = fakeBundle('1.1.0')
  assert.notEqual(referenceStamp(old).stamp, referenceStamp(next).stamp)
  assert.equal(refreshReference(repo, { scriptsDir: next }).status, 'written')
  assert.deepEqual(readStamp(reference(repo)), { kind: 'ours', stamp: referenceStamp(next).stamp })
  assert.match(readFileSync(reference(repo), 'utf8'), /version=1\.1\.0/)
})

test('워크트리에서 불러도 주 checkout 의 orch 루트에 쓰고, ORCH_DIR 이 있으면 그 폴더에 쓴다', () => {
  const repo = gitRepo()
  const tree = join(repo, '..', `${repo.split('/').pop()}-wt`)
  cleanup.push(tree)
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt', tree], { cwd: repo, env: { ...process.env, ...GIT_ISOLATION } })
  assert.equal(refreshReference(tree, { scriptsDir: SCRIPTS }).status, 'written')
  assert.ok(existsSync(reference(repo)))
  assert.ok(!existsSync(join(tree, '.orch')))
  const saved = process.env.ORCH_DIR
  process.env.ORCH_DIR = 'custom-orch'
  try {
    mkdirSync(join(repo, 'custom-orch'))
    const result = refreshReference(tree, { scriptsDir: SCRIPTS })
    assert.equal(result.file, join(repo, 'custom-orch', 'config.reference.jsonc'))
    assert.ok(existsSync(result.file))
  } finally {
    if (saved === undefined) delete process.env.ORCH_DIR
    else process.env.ORCH_DIR = saved
  }
})

test('교체에 실패하면 이전 참고 파일을 남기고 다음 호출에서 다시 쓴다', () => {
  const repo = gitRepo()
  refreshReference(repo, { scriptsDir: fakeBundle('1.0.0') })
  const before = readFileSync(reference(repo), 'utf8')
  const next = fakeBundle('2.0.0')
  assert.throws(
    () =>
      refreshReference(repo, {
        scriptsDir: next,
        rename: () => {
          throw new Error('디스크가 찼다')
        },
      }),
    /디스크가 찼다/,
  )
  assert.equal(readFileSync(reference(repo), 'utf8'), before)
  assert.equal(execFileSync('ls', ['-A', join(repo, '.orch')], { encoding: 'utf8' }).includes('.tmp'), false, '임시 파일이 남으면 안 된다')
  assert.equal(refreshReference(repo, { scriptsDir: next }).status, 'written')
  assert.match(readFileSync(reference(repo), 'utf8'), /version=2\.0\.0/)
})

test('표지 없는 같은 이름 파일과 Git 이 추적하는 파일은 보존한다', () => {
  const repo = gitRepo()
  writeFileSync(reference(repo), '{ "mine": true }\n')
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS }).status, 'kept-user')
  assert.equal(readFileSync(reference(repo), 'utf8'), '{ "mine": true }\n')
  const tracked = gitRepo()
  const env = { ...process.env, ...GIT_ISOLATION }
  writeFileSync(reference(tracked), renderReference({ stamp: 'old', version: '0' }))
  execFileSync('git', ['add', '-f', '.orch/config.reference.jsonc'], { cwd: tracked, env })
  assert.equal(refreshReference(tracked, { scriptsDir: SCRIPTS }).status, 'kept-tracked')
  assert.match(readFileSync(reference(tracked), 'utf8'), /stamp=old/)
})

test('orch 루트가 없으면 create 없이는 만들지 않고, create 면 루트를 만들어 Git 에서 제외한다', () => {
  const repo = gitRepo(false)
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS }).status, 'no-root')
  assert.ok(!existsSync(join(repo, '.orch')))
  assert.equal(refreshReference(repo, { scriptsDir: SCRIPTS, create: true }).status, 'written')
  assert.equal(status(repo), '')
})

test('가벼운 갱신 확인은 지문이 같으면 생성기를 띄우지 않고, 낡았거나 없을 때만 띄운다', () => {
  const repo = gitRepo()
  const calls: string[][] = []
  const spawn = ((_cmd: string, args: string[]) => {
    calls.push(args)
    return { status: 0, error: undefined }
  }) as unknown as typeof spawnSync
  assert.equal(refreshInChild(repo, SCRIPTS, spawn), 'spawned')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].some((arg) => arg.endsWith('config/config-reference.ts')))
  refreshReference(repo, { scriptsDir: SCRIPTS })
  assert.equal(refreshInChild(repo, SCRIPTS, spawn), 'current')
  assert.equal(calls.length, 1)
  assert.equal(refreshInChild(gitRepo(false), SCRIPTS, spawn), 'no-root')
  assert.equal(calls.length, 1)
})

test('진입점은 orch 루트가 있는 저장소에서 참고 파일을 만들고, --machine 호출과 루트 없는 저장소에서는 만들지 않는다', () => {
  const env = { ...process.env, ...GIT_ISOLATION, ORCH_SCRIPTS_DIR: SCRIPTS, ORCH_OUTPUT: '', CLAUDE_CONFIG_DIR: join(tmpdir(), 'no-claude-profile') }
  // git 밖 폴더는 그 폴더가 orch 루트의 기준이다. 저장소 안의 --machine 은 진입점이 --repo 를 채워 config 명령이 거절하므로 git 밖에서 본다
  const plain = realpathSync(mkdtempSync(join(tmpdir(), 'config-reference-machine-')))
  cleanup.push(plain)
  mkdirSync(join(plain, '.orch'))
  const machine = spawnSync(process.execPath, [BIN, 'config', 'show', '--machine'], { cwd: plain, env: { ...env, ORCH_MACHINE_CONFIG: join(plain, 'machine.json') }, encoding: 'utf8' })
  assert.equal(machine.status, 0, machine.stderr)
  assert.ok(!existsSync(reference(plain)), '--machine 호출은 저장소 파일을 만들지 않는다')
  const repo = gitRepo()
  const help = spawnSync(process.execPath, [BIN, 'config', 'show', '--help'], { cwd: repo, env, encoding: 'utf8' })
  assert.ok(!existsSync(reference(repo)), `도움말 호출은 파일을 만들지 않는다: ${help.stderr}`)
  const shown = spawnSync(process.execPath, [BIN, 'config', 'show'], { cwd: repo, env, encoding: 'utf8' })
  assert.equal(shown.status, 0, shown.stderr)
  assert.ok(existsSync(reference(repo)), shown.stderr)
  const bare = gitRepo(false)
  const none = spawnSync(process.execPath, [BIN, 'config', 'show'], { cwd: bare, env, encoding: 'utf8' })
  assert.equal(none.status, 0, none.stderr)
  assert.ok(!existsSync(join(bare, '.orch')), '루트가 없는 저장소에는 만들지 않는다')
})

const stub = (status: number, calls: string[][]) =>
  ((_cmd: string, args: string[]) => {
    calls.push(args)
    return { status, error: undefined }
  }) as unknown as typeof spawnSync

test('생성기가 실패하면 같은 지문으로 일정 시간 다시 띄우지 않고, 시간이 지나면 다시 시도한다', () => {
  const repo = gitRepo()
  const bundle = fakeBundle('1.0.0')
  const calls: string[][] = []
  const now = Date.now()
  assert.equal(refreshInChild(repo, bundle, stub(1, calls), now), 'failed')
  assert.equal(refreshInChild(repo, bundle, stub(1, calls), now + 1000), 'held')
  assert.equal(calls.length, 1, '실패 직후에는 명령마다 생성기를 띄우지 않는다')
  assert.equal(refreshInChild(repo, bundle, stub(0, calls), now + RETRY_MS + 1), 'spawned')
  assert.equal(calls.length, 2)
})

test('Git 이 추적해 보존한 참고 파일은 번들이 바뀔 때까지 생성기를 다시 띄우지 않는다', () => {
  const repo = gitRepo()
  writeFileSync(reference(repo), renderReference({ stamp: 'old', version: '0' }))
  execFileSync('git', ['add', '-f', '.orch/config.reference.jsonc'], { cwd: repo, env: { ...process.env, ...GIT_ISOLATION } })
  const bundle = fakeBundle('1.0.0')
  assert.equal(refreshReference(repo, { scriptsDir: bundle }).status, 'kept-tracked')
  const calls: string[][] = []
  assert.equal(refreshInChild(repo, bundle, stub(0, calls), Date.now() + 10 * RETRY_MS), 'held')
  assert.equal(calls.length, 0)
  assert.equal(refreshInChild(repo, fakeBundle('2.0.0'), stub(0, calls)), 'spawned', '번들이 바뀌면 다시 확인한다')
})

test('설치본은 낡은 참고 파일을 갱신하고, 체크아웃 번들은 orch 가 만든 파일을 덮어쓰지 않는다', () => {
  const repo = gitRepo()
  writeFileSync(reference(repo), renderReference({ stamp: 'old', version: '0' }))
  const calls: string[][] = []
  assert.equal(refreshInChild(repo, fakeBundle('1.0.0'), stub(0, calls)), 'spawned')
  assert.equal(refreshInChild(repo, SCRIPTS, stub(0, calls)), 'current', '체크아웃은 있는 파일을 그대로 둔다')
  assert.equal(calls.length, 1)
})

test('show --all 처럼 끝에 슬래시가 붙은 번들 경로와 진입점의 경로를 번갈아 써도 같은 지문으로 보고 다시 쓰지 않는다', () => {
  const repo = gitRepo()
  const bundle = fakeBundle('1.0.0')
  const slashed = `${bundle}/`
  assert.equal(referenceStamp(slashed).stamp, referenceStamp(bundle).stamp, '경로 끝 슬래시는 지문을 바꾸지 않는다')
  assert.equal(referenceStamp(relative(process.cwd(), bundle)).stamp, referenceStamp(bundle).stamp, '작업 폴더 기준 상대 경로도 같은 지문이다')
  assert.equal(refreshReference(repo, { scriptsDir: slashed }).status, 'written')
  const calls: string[][] = []
  assert.equal(refreshInChild(repo, bundle, stub(0, calls)), 'current', '진입점은 show --all 이 쓴 파일을 낡았다고 보지 않는다')
  assert.equal(calls.length, 0)
  assert.equal(refreshReference(repo, { scriptsDir: slashed }).status, 'unchanged')
  assert.equal(refreshReference(repo, { scriptsDir: bundle }).status, 'unchanged')
})

test('Git 저장소가 아닌 폴더는 .orch 가 있어도 참고 파일을 확인하지 않는다', () => {
  const plain = realpathSync(mkdtempSync(join(tmpdir(), 'config-reference-plain-')))
  cleanup.push(plain)
  mkdirSync(join(plain, '.orch'))
  const calls: string[][] = []
  assert.equal(refreshInChild(plain, fakeBundle('1.0.0'), stub(0, calls)), 'no-root')
  assert.equal(calls.length, 0)
})

test('표지는 참고 파일의 첫 줄에 있다', () => {
  assert.match(renderReference({ stamp: 'abc', version: '1' }).split('\n')[0], /^\/\/ orch-config-reference stamp=abc /)
})
