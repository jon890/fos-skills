// orch pr reply 가 인자를 review-fix 의 reply-batch 로 넘기는지 본다. GitHub 호출은 reply-batch 의 테스트가 맡는다
// 프로세스를 띄우지 않는다. reply-batch 실행은 가짜(ReplyDeps)나 review_threads.ts 의 main 을 이 프로세스에서 부르는 것으로 대신한다.
// 진입점이 `orch pr reply` 를 이 스크립트로 넘기는지는 진입점 main 을 함수로 불러 본다(tests/helpers/entry-start.ts).
import assert from 'node:assert/strict'
import fs, { writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { main as threads } from '../../../review-fix/scripts/review_threads.ts'
import { main as orch } from '../../bin/orch.ts'
import { throughEntry } from '../../tests/helpers/entry-start.ts'
import { inProcess } from '../../tests/helpers/in-process.ts'
import { main, RATE_LIMIT_RETRIES, rateLimitWaitSeconds, replyBatchArgs, THREADS_SCRIPT, Usage } from './pr-reply.ts'
import type { BatchRun, ReplyDeps } from './pr-reply.ts'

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

test('고치지 않고 근거를 회신해 닫는 --resolve --no-fix 는 수정 커밋 없이 reply-batch 로 넘긴다', () => {
  assert.deepEqual(replyBatchArgs(['--pr', '12', '--resolve', '--no-fix', 'map.tsv']), ['reply-batch', '--pr', '12', '--resolve', '--no-fix', 'map.tsv'])
  assert.deepEqual(replyBatchArgs(['--pr', '12', '--no-fix', '--resolve', '--dry-run', 'map.tsv']), ['reply-batch', '--pr', '12', '--resolve', '--no-fix', '--dry-run', 'map.tsv'])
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
    [['--pr', '12', '--resolve', 'map.tsv'], /--fix-commit.*--no-fix/],
    [['--pr', '12', '--no-fix', 'map.tsv'], /--no-fix 는 --resolve 와 함께/],
    [['--pr', '12', '--resolve', '--no-fix', '--fix-commit', SHA, 'map.tsv'], /함께 주지 않는다/],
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

for (const { scenario, argv, stream, status } of [
  { scenario: '회신 도움말에 JSON 과 TSV map 형식과 호출 예시를 출력한다', argv: ['--help'], stream: 'log', status: 0 },
  { scenario: '회신 인자가 없으면 JSON 과 TSV map 형식과 호출 예시를 오류로 출력한다', argv: [], stream: 'error', status: 2 },
] as const) {
  test(scenario, (t) => {
    const output = t.mock.method(console, stream, () => {})
    assert.equal(main([...argv], '/nonexistent/review_threads.ts'), status)
    const usage = output.mock.calls.flatMap((call) => call.arguments).join('\n')
    assert.match(usage, /사용법: orch pr reply/)
    assert.match(usage, /\{"THREAD_ID": "본문"\}/)
    assert.match(usage, /THREAD_ID<탭>본문파일/)
    assert.match(usage, /map 파일이 있는 폴더 기준/)
    assert.match(usage, /표준 입력에서 읽는다/)
    assert.match(usage, /orch pr reply --repo owner\/repo --pr 1 map\.json/)
    assert.match(usage, /orch pr reply --repo owner\/repo --pr 1 map\.tsv/)
  })
}

test('review-fix 스크립트가 설치돼 있지 않으면 3 으로 끝나고 무엇이 빠졌는지 알린다', (t) => {
  const err = speak(t)
  assert.equal(main(['--pr', '12', 'map.tsv'], '/nonexistent/review_threads.ts'), 3)
  assert.match(err.join('\n'), /review-fix 스크립트가 없다/)
})

// reply-batch 를 부르는 대신 차례대로 결과를 내는 가짜. 부른 인자와 stdin, 기다린 초를 남긴다
function fakeBatch(t: TestContext, results: BatchRun[], stdin = '') {
  speak(t)
  const calls: { args: string[]; input: string | undefined }[] = []
  const slept: number[] = []
  const err: string[] = []
  const deps: ReplyDeps = {
    runBatch: (args, input) => {
      calls.push({ args, input })
      return results[Math.min(calls.length - 1, results.length - 1)]
    },
    sleep: (seconds) => slept.push(seconds),
    readStdin: () => stdin,
    writeErr: (text) => err.push(text),
  }
  return { deps, calls, slept, err: () => err.join('') }
}

const SECONDARY: BatchRun = { status: 1, stderr: 'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.\n' }
const PRIMARY: BatchRun = { status: 1, stderr: 'GraphQL: API rate limit already exceeded for user ID 1.\n' }
const OK: BatchRun = { status: 0, stderr: '' }

test('GitHub 보조 한도로 reply-batch 가 실패하면 API-WAIT 를 알리고 기다렸다가 같은 인자로 다시 회신한다', (t) => {
  const script = fileURLToPath(import.meta.url)
  const f = fakeBatch(t, [SECONDARY, PRIMARY, OK])
  assert.equal(main(['--pr', '12', 'map.tsv'], script, f.deps), 0)
  assert.equal(f.calls.length, 3)
  assert.deepEqual(f.calls[2].args, [script, 'reply-batch', '--pr', '12', 'map.tsv'])
  assert.deepEqual(f.slept, [60, 120])
  assert.match(f.err(), /API-WAIT 12 GitHub API 한도 초과\. 60초 뒤 다시 회신한다/)
  assert.match(f.err(), /secondary rate limit/)
})

test('한도가 아닌 실패와 확인이 필요해 멈춘 3 은 기다리지 않고 그 종료 코드로 끝난다', (t) => {
  const script = fileURLToPath(import.meta.url)
  for (const result of [
    { status: 1, stderr: 'GraphQL: Could not resolve to a node\n' },
    { status: 3, stderr: 'API rate limit exceeded\n' },
  ]) {
    const f = fakeBatch(t, [result])
    assert.equal(main(['--pr', '12', 'map.tsv'], script, f.deps), result.status)
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.slept, [])
  }
})

test('다시 시도해도 한도가 풀리지 않으면 정한 횟수만 기다린 뒤 1 로 끝나고 다시 돌릴 때를 알린다', (t) => {
  const f = fakeBatch(t, [PRIMARY])
  assert.equal(main(['--pr', '12', 'map.tsv'], fileURLToPath(import.meta.url), f.deps), 1)
  assert.equal(f.calls.length, RATE_LIMIT_RETRIES + 1)
  assert.deepEqual(
    f.slept,
    Array.from({ length: RATE_LIMIT_RETRIES }, (_, k) => rateLimitWaitSeconds(k)),
  )
  assert.match(f.err(), /한도가 풀린 뒤 같은 명령을 다시 돌린다/)
})

test('기다리는 시간은 60초에서 두 배씩 늘어 900초를 넘지 않는다', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(rateLimitWaitSeconds), [60, 120, 240, 480, 900, 900])
})

test('map 을 stdin 으로 받으면 처음 한 번 읽어 다시 회신할 때도 같은 내용을 넘긴다', (t) => {
  const f = fakeBatch(t, [SECONDARY, OK], '{"T1": "고쳤습니다"}')
  assert.equal(main(['--pr', '12', '-'], fileURLToPath(import.meta.url), f.deps), 0)
  assert.deepEqual(
    f.calls.map((c) => c.input),
    ['{"T1": "고쳤습니다"}', '{"T1": "고쳤습니다"}'],
  )
})

test('진입점은 orch pr reply 를 이 스크립트로 넘긴다', async (t) => {
  const dir = tempDir('pr-reply-', t)
  const r = await throughEntry((start) => orch(['pr', 'reply', '--pr', '12', 'map.json'], start), dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [['pr/pr-reply.ts', ['--pr', '12', 'map.json']]],
  )
})

test('설치된 review-fix 의 reply-batch 까지 닿고, 그 스크립트의 종료 코드를 그대로 낸다', async (t) => {
  const dir = tempDir('pr-reply-', t)
  const map = join(dir, 'map.json')
  // 꼴이 틀린 map 은 reply-batch 가 GitHub 를 부르기 전에 2 로 멈춘다
  writeFileSync(map, '[1, 2]')
  const batches: string[][] = []
  // review_threads.ts 는 stderr 를 fs.writeSync(2) 로 쓴다. 자식의 stderr 처럼 모아 runBatch 의 결과로 돌려준다
  let childErr = ''
  const realWriteSync = fs.writeSync
  const mocked = t.mock.method(fs, 'writeSync', (fd: number, data: string | Uint8Array, ...rest: unknown[]) => {
    if (fd !== 2) return (realWriteSync as (...a: unknown[]) => number)(fd, data, ...rest)
    childErr += typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
    return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
  })
  syncBuiltinESMExports()
  t.after(() => {
    mocked.mock.restore()
    syncBuiltinESMExports()
  })
  const deps: ReplyDeps = {
    // reply-batch 자식 대신 review_threads.ts 의 main 을 부른다
    runBatch: ([script, ...args]) => {
      batches.push([script, ...args])
      childErr = ''
      const status = threads(args)
      return { status, stderr: childErr }
    },
    sleep: () => assert.fail('한도 초과가 아니면 기다리지 않는다'),
    readStdin: () => assert.fail('map 파일을 받으면 stdin 을 읽지 않는다'),
    writeErr: (text) => process.stderr.write(text),
  }
  const done = await inProcess(() => main(['--pr', '12', map], THREADS_SCRIPT, deps), { cwd: dir })
  assert.equal(done.code, 2, done.stderr)
  assert.deepEqual(done.spawned, [])
  assert.deepEqual(batches, [[THREADS_SCRIPT, 'reply-batch', '--pr', '12', map]])
  assert.match(done.stderr, /review_threads\.ts/)
  assert.doesNotMatch(done.stderr, /사용법: orch pr reply/)
})
