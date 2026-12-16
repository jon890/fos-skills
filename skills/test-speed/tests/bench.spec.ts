// test-speed 의 전후 측정 스크립트(scripts/bench.ts) 테스트.
// 기준 복사본의 Git 명령과 측정 실행에는 메모리 가짜의 결과를 넣는다.

import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { MemoryGit } from '../../../modules/testkit/git-memory.ts'
import { heavyCommand, main, makeBaseCopy, bench, order, parseArgs, nodeLogPassCount, passCount, render, type RunResult } from '../scripts/bench.ts'

const roots: string[] = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

function temp(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bench-spec-')))
  roots.push(root)
  return root
}

function repo() {
  const root = temp()
  const memory = new MemoryGit()
  function git(cwd: string, ...args: string[]): string {
    const done = memory.run(args, { cwd })
    assert.equal(done.code, 0, done.stderr)
    return done.stdout.trim()
  }
  git(root, 'init', '-q', '-b', 'main')
  writeFileSync(join(root, 'package.json'), '{}\n')
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(root, 'side.txt'), 'before')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  const base = git(root, 'rev-parse', 'HEAD')
  writeFileSync(join(root, 'side.txt'), 'after')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'fix')
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })

  const calls: { args: string[]; cwd: string }[] = []
  function runGit(args: string[], cwd: string) {
    calls.push({ args, cwd })
    // 가짜 Git 의 clone 은 일반 복제를 한다. 복사본 검사는 아래에서 실제로 넘긴 옵션과 detach 뒤의 파일을 본다.
    const command = args[0] === 'clone' ? args.filter((arg) => arg !== '--shared' && arg !== '--no-checkout') : args
    const done = memory.run(command, { cwd })
    assert.notEqual(done.code, 129, done.stderr)
    return { ok: done.code === 0, out: done.stdout.trim(), err: done.stderr.trim() }
  }
  return { root, base, git, runGit, calls }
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
    const { root, base, git, runGit, calls } = repo()
    const dir = join(temp(), 'before')
    assert.deepEqual(makeBaseCopy(root, base, dir, runGit), { sha: base, linked: ['node_modules'] })
    assert.deepEqual(calls, [
      { args: ['rev-parse', '--verify', `${base}^{commit}`], cwd: root },
      { args: ['clone', '-q', '--shared', '--no-checkout', root, dir], cwd: root },
      { args: ['checkout', '-q', '--detach', base], cwd: dir },
      { args: ['ls-files', '--', 'package.json', '**/package.json'], cwd: root },
    ])
    assert.equal(git(dir, 'rev-parse', 'HEAD'), base)
    assert.equal(readFileSync(join(dir, 'side.txt'), 'utf8'), 'before')
    assert.deepEqual(git(dir, 'ls-files').split('\n').sort(), ['.gitignore', 'package.json', 'side.txt'])
    assert.ok(lstatSync(join(dir, 'node_modules')).isSymbolicLink())
    assert.ok(existsSync(join(dir, 'node_modules', 'dep')))
  })

  test('기준 커밋을 찾지 못하면 이유 문자열을 낸다', () => {
    const { root, runGit } = repo()
    const copy = makeBaseCopy(root, 'no-such-ref', join(temp(), 'before'), runGit)
    assert.match(String(copy), /기준 커밋을 찾지 못했다: no-such-ref/)
  })
})

async function invoke(args: string[], options: Parameters<typeof main>[1] = {}) {
  let stdout = ''
  let stderr = ''
  const code = await main(args, {
    env: {},
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
    wrap: () => assert.fail('대기열을 부르면 안 된다'),
    measure: () => assert.fail('측정을 부르면 안 된다'),
    ...options,
  })
  const logs = /^로그: (.+)$/m.exec(stdout)?.[1]
  if (logs) roots.push(logs)
  return { code, stdout, stderr, logs }
}

describe('명령 경계', () => {
  test('before 와 after 를 번갈아 돌려 표를 내고, 실행마다 출력을 로그로 남기며, 측정이 끝나면 기준 복사본을 지운다', async () => {
    const { root, base, runGit } = repo()
    const sides: string[] = []
    const done = await invoke(['--repo', root, '--base', base, '--runs', '2', '--no-slot', '--', 'node', '-v'], {
      measure: (opts, log) =>
        bench(opts, log, runGit, async (command, cwd) => {
          assert.deepEqual(command, ['node', '-v'])
          sides.push(readFileSync(join(cwd, 'side.txt'), 'utf8'))
          return { seconds: 0.1, code: 0, output: 'ℹ pass 3\n' }
        }),
    })
    assert.equal(done.code, 0, done.stderr)
    assert.deepEqual(sides, ['before', 'after', 'before', 'after'])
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
    assert.ok(done.logs, done.stdout)
    assert.equal(readFileSync(join(done.logs, '1-before.log'), 'utf8'), 'ℹ pass 3\n')
    assert.ok(existsSync(join(done.logs, '4-after.log')))
    const kept = /기준 복사본: (.+?) \(/.exec(done.stderr)?.[1]
    assert.ok(kept && !existsSync(kept), done.stderr)
  })

  test('실패한 실행이 있으면 종료 코드 1 이다', async () => {
    const { root, base, runGit } = repo()
    const done = await invoke(['--repo', root, '--base', base, '--runs', '1', '--no-slot', '--', 'node'], {
      measure: (opts, log) => bench(opts, log, runGit, async (_command, cwd) => ({ seconds: 0.1, code: cwd === root ? 1 : 0, output: '' })),
    })
    assert.equal(done.code, 1, done.stderr)
    assert.match(done.stdout, /\| 2 \| after \| [\d.]+ \| [\d.]+ \| - \| 1 \|/)
  })

  test('대기열은 측정할 명령을 환경으로 넘기고 자리를 받은 뒤 그 명령을 측정한다', async () => {
    const argv = ['--runs', '1', '--', 'node', 'run-tests.ts-marker.js']
    const done = await invoke(argv, {
      wrap: async (forwarded) => {
        const { args, env } = heavyCommand(forwarded)
        assert.deepEqual(args.slice(0, 3), ['slot', 'heavy', '--'])
        assert.ok(!args.some((arg) => arg.includes('run-tests')), JSON.stringify(args))
        const wrapped = await invoke([], {
          env: { ...env, HEAVY_SLOT_HELD: '1' },
          measure: async (opts) => {
            assert.deepEqual(opts.command, ['node', 'run-tests.ts-marker.js'])
            assert.equal(opts.runs, 1)
            return { lines: ['| 1 | before |'], code: 0 }
          },
        })
        assert.match(wrapped.stdout, /\| 1 \| before \|/, wrapped.stderr)
        return wrapped.code
      },
    })
    assert.equal(done.code, 0, done.stderr)
  })

  test('원격에서 돌게 되면 측정하지 않고 이유와 함께 종료 코드 2 다', async () => {
    const done = await invoke(['--', 'true'], { env: { HEAVY_SLOT_HELD: 'remote' } })
    assert.equal(done.code, 2)
    assert.match(done.stderr, /기준 커밋 이력이 없어/)
  })

  test('명령 없이 부르면 사용법을 내고 종료 코드 2 다', async () => {
    const done = await invoke(['--no-slot'])
    assert.equal(done.code, 2)
    assert.match(done.stderr, /사용: node bench\.ts/)
  })
})
