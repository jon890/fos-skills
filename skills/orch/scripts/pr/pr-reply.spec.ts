// orch pr reply 가 인자를 review-fix 의 reply-batch 로 넘기는지 본다. GitHub 호출은 reply-batch 의 테스트가 맡는다
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { main, replyBatchArgs, Usage } from './pr-reply.ts'

const SCRIPT = fileURLToPath(new URL('./pr-reply.ts', import.meta.url))
const SHA = 'a'.repeat(40)

function speak(t: TestContext) {
  const err: string[] = []
  t.mock.method(console, 'error', (...args: unknown[]) => {
    err.push(args.map(String).join(' '))
  })
  t.mock.method(console, 'log', () => {})
  return err
}

test('회신 map 과 PR 번호, 해결 옵션을 reply-batch 인자로 그대로 넘긴다', () => {
  assert.deepEqual(replyBatchArgs(['--pr', '12', 'map.tsv']), ['reply-batch', '--pr', '12', 'map.tsv'])
  assert.deepEqual(replyBatchArgs(['--pr', '12', '--map', 'map.json', '--resolve', '--fix-commit', SHA, '--dry-run', '--repo', 'o/r']), [
    'reply-batch',
    '--pr',
    '12',
    '--resolve',
    '--fix-commit',
    SHA,
    '--dry-run',
    '--repo',
    'o/r',
    'map.json',
  ])
  assert.deepEqual(replyBatchArgs(['--pr', '12', '-']), ['reply-batch', '--pr', '12', '-'])
})

test('사용자 확인이 필요한 --with-pending 과 --allow-refs 는 받지 않아 허용된 명령으로 확인을 건너뛰지 못한다', () => {
  for (const flag of ['--with-pending', '--allow-refs', '--allow-refs=1']) {
    assert.throws(
      () => replyBatchArgs(['--pr', '12', flag, 'map.tsv']),
      (e: unknown) => e instanceof Usage && /사용자 확인/.test(e.message),
    )
  }
})

test('PR 번호, map 개수, 해결 커밋이 틀리면 사용법 오류다', () => {
  const cases: [string[], RegExp][] = [
    [['map.tsv'], /--pr/],
    [['--pr', 'x', 'map.tsv'], /--pr/],
    [['--pr', '12'], /map 파일을 하나/],
    [['--pr', '12', 'a.tsv', 'b.tsv'], /map 파일을 하나/],
    [['--pr', '12', '--resolve', 'map.tsv'], /--fix-commit/],
    [['--pr', '12', '--fix-commit', SHA, 'map.tsv'], /--resolve 와 함께/],
    [['--pr', '12', '--resolve', '--fix-commit', 'abc123', 'map.tsv'], /40자리/],
    [['--pr', '12', '--repo', '/tmp/repo', 'map.tsv'], /<owner>\/<repo>/],
    [['--pr', '12', '--unknown', 'map.tsv'], /--unknown/],
  ]
  for (const [argv, reason] of cases) {
    assert.throws(
      () => replyBatchArgs(argv),
      (e: unknown) => e instanceof Usage && reason.test(e.message),
      argv.join(' '),
    )
  }
})

test('인자가 틀리면 reply-batch 를 부르지 않고 사용법과 함께 2 로 끝난다', (t) => {
  const err = speak(t)
  assert.equal(main(['--pr', '12'], '/nonexistent/review_threads.ts'), 2)
  assert.match(err.join('\n'), /사용법: orch pr reply/)
})

test('review-fix 스크립트가 설치돼 있지 않으면 3 으로 끝나고 무엇이 빠졌는지 알린다', (t) => {
  const err = speak(t)
  assert.equal(main(['--pr', '12', 'map.tsv'], '/nonexistent/review_threads.ts'), 3)
  assert.match(err.join('\n'), /review-fix 스크립트가 없다/)
})

test('명령으로 띄우면 review-fix 의 reply-batch 까지 닿고, 그 스크립트의 종료 코드를 그대로 낸다', (t) => {
  const dir = tempDir('pr-reply-', t)
  const map = join(dir, 'map.json')
  // 꼴이 틀린 map 은 reply-batch 가 GitHub 를 부르기 전에 2 로 멈춘다
  writeFileSync(map, '[1, 2]')
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, '--pr', '12', map], { cwd: dir, encoding: 'utf8' })
  assert.equal(done.status, 2, done.stderr)
  assert.match(done.stderr, /review_threads\.ts/)
  assert.doesNotMatch(done.stderr, /사용법: orch pr reply/)
})
