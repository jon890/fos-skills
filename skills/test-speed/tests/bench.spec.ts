// test-speed 의 전후 측정 스크립트(scripts/bench.ts) 테스트.
// 순서, 통과 수 읽기, 표는 순수 함수로 보고, 기준 복사본과 번갈아 실행은 임시 git 저장소로 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { makeBaseCopy, order, parseArgs, nodeLogPassCount, passCount, render, type RunResult } from '../scripts/bench.ts'

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'bench.ts')
// ──

// 부모 실행기가 대기열(orch slot heavy) 안에서 이 파일을 돌리면 HEAVY_SLOT_HELD 가, bench 가 자신을 다시 띄운 자리면
// TEST_SPEED_BENCH_ARGV 가 넘어와 bench.ts 의 분기가 바뀐다. 기본 환경에서 지우고, 필요한 시나리오만 직접 넣는다.
const { HEAVY_SLOT_HELD: _held, TEST_SPEED_BENCH_ARGV: _argv, ...PARENT_ENV } = process.env
const ENV = { ...PARENT_ENV, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

function temp(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bench-spec-')))
  roots.push(root)
  return root
}

function git(cwd: string, ...args: string[]): string {
  const done = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  return done.stdout.trim()
}

// 첫 커밋은 side.txt 가 before, 둘째 커밋은 after 다. 둘째 커밋 위에서 작업 중인 저장소를 낸다
function repo(): { root: string; base: string } {
  const root = temp()
  git(root, 'init', '-q')
  writeFileSync(join(root, 'package.json'), '{}\n')
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(root, 'side.txt'), 'before')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  const base = git(root, 'rev-parse', 'HEAD')
  writeFileSync(join(root, 'side.txt'), 'after')
  git(root, 'commit', '-q', '-am', 'fix')
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
  return { root, base }
}

describe('순서와 표', () => {
  test('쪽마다 N 번을 before 부터 번갈아 돈다', () => {
    assert.deepEqual(order(2), ['before', 'after', 'before', 'after'])
    assert.equal(order(3).length, 6)
  })

  test('통과 수는 run-tests, node --test, Playwright 요약 가운데 마지막 줄에서 읽고 없으면 null 이다', () => {
    assert.equal(passCount('통과 a.spec.ts 1.0s\n결과: 통과 12, 실패 0, 전체 12, 걸린 시간 3.0s\n'), 12)
    assert.equal(passCount('ℹ tests 5\nℹ pass 4\nℹ fail 1\n'), 4)
    assert.equal(passCount('# pass 7\n'), 7)
    assert.equal(passCount('  9 passed (3.2s)\n'), 9)
    assert.equal(passCount('결과: 통과 1, 실패 0\n결과: 통과 3, 실패 0\n'), 3)
    assert.equal(passCount('nothing here'), null)
  })

  test('run-tests 처럼 끝 줄이 파일 수여도 결과 폴더 node.log 의 테스트 수를 통과 칸으로 읽는다', () => {
    const dir = temp()
    writeFileSync(join(dir, 'node.log'), 'ℹ tests 100\nℹ pass 100\nℹ fail 0\n')
    const text = `결과 폴더: ${dir} (node 파일 6개, 동시 4개)\n결과: 통과 6, 실패 0, 전체 6, 걸린 시간 3.0s\n`
    assert.equal(nodeLogPassCount(text), 100)
    assert.equal(nodeLogPassCount('결과: 통과 6, 실패 0\n'), null)
    assert.equal(nodeLogPassCount(`결과 폴더: ${join(dir, 'none')} (node 파일 1개)\n`), null)
  })

  test('한쪽에 실패한 실행이 있으면 그쪽 요약 줄에 실패한 순서와 비교 무의미 경고를 붙인다', () => {
    const lines = render([
      { index: 1, side: 'before', seconds: 12, load: 1, passed: null, code: 1 },
      { index: 2, side: 'after', seconds: 4, load: 1, passed: 5, code: 0 },
    ])
    assert.equal(lines[4], 'before: 가장 작은 값 12.0s, 가운데 값 12.0s, 실패한 실행 1회(1번)라 비교 무의미')
    assert.equal(lines[5], 'after: 가장 작은 값 4.0s, 가운데 값 4.0s')
  })

  test('표는 실행마다 순서, 쪽, 시간, 부하, 통과, 종료 코드 칸을 내고 쪽마다 가장 작은 값과 가운데 값 줄을 붙인다', () => {
    const results: RunResult[] = [
      { index: 1, side: 'before', seconds: 10, load: 2, passed: 5, code: 0 },
      { index: 2, side: 'after', seconds: 4, load: 2.5, passed: 5, code: 0 },
      { index: 3, side: 'before', seconds: 12, load: 3, passed: null, code: 1 },
      { index: 4, side: 'after', seconds: 6, load: 1, passed: 5, code: 0 },
    ]
    assert.deepEqual(render(results), [
      '| 순서 | 쪽 | 시간(초) | 부하(1분) | 통과 | 종료 코드 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| 1 | before | 10.0 | 2.0 | 5 | 0 |',
      '| 2 | after | 4.0 | 2.5 | 5 | 0 |',
      '| 3 | before | 12.0 | 3.0 | - | 1 |',
      '| 4 | after | 6.0 | 1.0 | 5 | 0 |',
      'before: 가장 작은 값 10.0s, 가운데 값 11.0s, 실패한 실행 1회(3번)라 비교 무의미',
      'after: 가장 작은 값 4.0s, 가운데 값 5.0s',
    ])
  })

  test('명령이 없거나 --runs 가 1 미만이면 인자 오류 문자열을 낸다', () => {
    assert.equal(typeof parseArgs(['--runs', '2']), 'string')
    assert.equal(typeof parseArgs(['--runs', '0', '--', 'true']), 'string')
    assert.deepEqual(parseArgs(['--base', 'HEAD~1', '--runs', '2', '--no-slot', '--', 'node', '-v']), {
      base: 'HEAD~1',
      runs: 2,
      repo: null,
      keep: false,
      slot: false,
      command: ['node', '-v'],
    })
  })
})

describe('기준 복사본', () => {
  test('복사본은 기준 커밋을 꺼낸 git 저장소이고 저장소의 node_modules 를 링크한다', () => {
    const { root, base } = repo()
    const dir = join(temp(), 'before')
    const copy = makeBaseCopy(root, base, dir)
    assert.equal(typeof copy, 'object', String(copy))
    assert.equal(git(dir, 'rev-parse', 'HEAD'), base)
    assert.equal(readFileSync(join(dir, 'side.txt'), 'utf8'), 'before')
    assert.deepEqual(git(dir, 'ls-files').split('\n').sort(), ['.gitignore', 'package.json', 'side.txt'])
    assert.ok(lstatSync(join(dir, 'node_modules')).isSymbolicLink())
    assert.ok(existsSync(join(dir, 'node_modules', 'dep')))
  })

  test('기준 커밋을 찾지 못하면 이유 문자열을 낸다', () => {
    const { root } = repo()
    const copy = makeBaseCopy(root, 'no-such-ref', join(temp(), 'before'))
    assert.match(String(copy), /기준 커밋을 찾지 못했다: no-such-ref/)
  })
})

describe('명령 경계', () => {
  test('before 와 after 를 번갈아 돌려 표를 내고, 실행마다 출력을 로그로 남기며, 측정이 끝나면 기준 복사본을 지운다', () => {
    const { root, base } = repo()
    const log = join(temp(), 'order.log')
    const command = ['node', '-e', `require('node:fs').appendFileSync(${JSON.stringify(log)}, require('node:fs').readFileSync('side.txt', 'utf8') + '\\n'); console.log('ℹ pass 3')`]
    const done = spawnSync(process.execPath, [SCRIPT, '--base', base, '--runs', '2', '--no-slot', '--', ...command], { cwd: root, env: ENV, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['before', 'after', 'before', 'after'])
    const rows = done.stdout.trim().split('\n')
    assert.equal(rows[0], '| 순서 | 쪽 | 시간(초) | 부하(1분) | 통과 | 종료 코드 |')
    assert.deepEqual(
      rows.slice(2, 6).map((row) => row.split(' | ').slice(1, 2).concat(row.split(' | ').slice(4))),
      [
        ['before', '3', '0 |'],
        ['after', '3', '0 |'],
        ['before', '3', '0 |'],
        ['after', '3', '0 |'],
      ],
    )
    assert.match(rows[6], /^before: 가장 작은 값 \d+\.\ds, 가운데 값 \d+\.\ds$/)
    const logs = /^로그: (\S+)$/.exec(rows[8])?.[1]
    assert.ok(logs, done.stdout)
    roots.push(logs)
    assert.equal(readFileSync(join(logs, '1-before.log'), 'utf8'), 'ℹ pass 3\n')
    assert.ok(existsSync(join(logs, '4-after.log')))
    const kept = /기준 복사본: (\S+)/.exec(done.stderr)?.[1]
    assert.ok(kept && !existsSync(kept), done.stderr)
  })

  test('실패한 실행이 있으면 종료 코드 1 이다', () => {
    const { root, base } = repo()
    const done = spawnSync(
      process.execPath,
      [SCRIPT, '--base', base, '--runs', '1', '--no-slot', '--', 'node', '-e', "process.exit(require('node:fs').readFileSync('side.txt','utf8') === 'after' ? 1 : 0)"],
      { cwd: root, env: ENV, encoding: 'utf8' },
    )
    assert.equal(done.status, 1, done.stderr)
    assert.match(done.stdout, /\| 2 \| after \| [\d.]+ \| [\d.]+ \| - \| 1 \|/)
  })

  test('대기열로 다시 띄울 때 측정할 명령을 명령 줄에 보이지 않게 넘겨 원격 실행 대상이 되지 않는다', () => {
    const { root, base } = repo()
    const bin = temp()
    const seen = join(bin, 'argv.json')
    // 가짜 orch: 받은 인자를 적고, -- 뒤 명령을 대기열을 쥔 것처럼 HEAVY_SLOT_HELD 를 주어 실행한다
    writeFileSync(
      join(bin, 'orch'),
      `#!/usr/bin/env node
const { writeFileSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
writeFileSync(${JSON.stringify(seen)}, JSON.stringify(args))
const cmd = args.slice(args.indexOf('--') + 1)
process.exit(spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit', env: { ...process.env, HEAVY_SLOT_HELD: '1' } }).status ?? 2)
`,
      { mode: 0o755 },
    )
    const env = { ...ENV, PATH: `${bin}:${ENV.PATH}` }
    const done = spawnSync(process.execPath, [SCRIPT, '--base', base, '--runs', '1', '--', 'node', 'run-tests.ts-marker.js'], { cwd: root, env, encoding: 'utf8' })
    const args = JSON.parse(readFileSync(seen, 'utf8')) as string[]
    assert.deepEqual(args.slice(0, 3), ['slot', 'heavy', '--'])
    assert.ok(!args.some((arg) => arg.includes('run-tests')), JSON.stringify(args))
    assert.match(done.stdout, /\| 1 \| before \|/, done.stderr)
  })

  test('원격에서 돌게 되면(HEAVY_SLOT_HELD=remote) 측정하지 않고 이유와 함께 종료 코드 2 다', () => {
    const done = spawnSync(process.execPath, [SCRIPT, '--', 'true'], { env: { ...ENV, HEAVY_SLOT_HELD: 'remote' }, encoding: 'utf8' })
    assert.equal(done.status, 2)
    assert.match(done.stderr, /기준 커밋 이력이 없어/)
  })

  test('명령 없이 부르면 사용법을 내고 종료 코드 2 다', () => {
    const done = spawnSync(process.execPath, [SCRIPT, '--no-slot'], { env: ENV, encoding: 'utf8' })
    assert.equal(done.status, 2)
    assert.match(done.stderr, /사용: node bench\.ts/)
  })
})
