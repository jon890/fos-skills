// GitHub 포트를 고르는 자리(github(), withGitHub)와 옛 글을 만드는 함수(failureText, renderShape)를 본다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { GhRateLimit, withGhRetryableErrors } from './gh-call.ts'
import { ghPort } from './gh-port.ts'
import { MemoryGitHub } from '../../../tests/fixtures/github-memory-model.ts'
import { failureText, github, renderShape, withGitHub } from './port.ts'

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '../../../scripts/lib/github')

describe('포트 고르기', () => {
  test('withGitHub 밖이면 gh 구현, 안이면 준 포트를 쓴다', async () => {
    assert.equal(github(), ghPort)
    const memory = new MemoryGitHub()
    assert.equal(
      withGitHub(memory, () => github()),
      memory,
    )
    assert.equal(
      await withGitHub(memory, async () => {
        await Promise.resolve()
        return github()
      }),
      memory,
      'await 뒤에도 준 포트가 남아야 한다',
    )
    assert.equal(github(), ghPort)
  })

  test('gh 구현을 import 하지 않은 새 프로세스에서 port.ts 만 불러도 github() 가 gh 구현이다', () => {
    const port = pathToFileURL(join(SCRIPTS, 'port.ts')).href
    const gh = pathToFileURL(join(SCRIPTS, 'gh-port.ts')).href
    const code = `const p = await import(${JSON.stringify(port)}); const port = p.github(); const g = await import(${JSON.stringify(gh)}); console.log(port === g.ghPort)`
    const done = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    assert.equal(done.stdout.trim(), 'true')
  })
})

describe('옛 글', () => {
  const failure = { code: 1, stdout: 'out', stderr: ' HTTP 404 \n', command: 'gh pr view 5' }

  test('failureText 는 ghJson 이 내던 종료 코드 글과 JSON 아님 글을 그대로 만든다', () => {
    assert.equal(failureText({ kind: 'exit', ...failure }), 'gh pr view 5 가 종료 코드 1 로 끝났다: HTTP 404')
    assert.equal(failureText({ kind: 'skipped', ...failure, stderr: '' }), 'gh pr view 5 가 종료 코드 1 로 끝났다: out')
    assert.equal(failureText({ kind: 'parse', ...failure, code: 0 }), 'gh pr view 5 의 출력이 JSON 이 아니다')
  })

  test('renderShape 는 pr view --jq 꼴마다 끝 줄바꿈을 뗀 옛 출력과 같은 글을 만든다', () => {
    assert.equal(renderShape('.mergeable', { mergeable: 'MERGEABLE' }), 'MERGEABLE')
    assert.equal(renderShape('.isDraft', { isDraft: false }), 'false')
    assert.equal(renderShape('.url', {}), 'null')
    assert.equal(renderShape('.mergeCommit.oid // ""', { mergeCommit: null }), '')
    assert.equal(renderShape('.mergeCommit.oid // ""', { mergeCommit: { oid: 'abc' } }), 'abc')
    assert.equal(renderShape('{title, author: .author.login, isDraft} | tojson', { title: 't', author: { login: 'octo' }, isDraft: true }), '{"title":"t","author":"octo","isDraft":true}')
    assert.equal(renderShape('.', { state: 'OPEN' }), '{"state":"OPEN"}')
    assert.throws(() => renderShape('.a.b', {}), /알 수 없는 PR 필드 꼴/)
  })
})

describe('미해결 스레드 명령의 실패', () => {
  const ref = { host: 'github.com', slug: 'o/r' }
  const pr = { number: '7', branch: 'feat' }
  const limited = 'gh: API rate limit already exceeded'

  test('재시도 모드에서 한도 오류면 gh 구현과 메모리 모델 모두 GhRateLimit 을 던진다', async () => {
    await assert.rejects(
      withGhRetryableErrors(() => ghPort.pulls.unresolvedThreads(ref, pr, `echo "${limited}" >&2; exit 1`)),
      GhRateLimit,
    )
    const memory = new MemoryGitHub().failNext('pulls.unresolvedThreads', { kind: 'exit', stderr: `${limited}\n` })
    await assert.rejects(
      withGhRetryableErrors(() => memory.pulls.unresolvedThreads(ref, pr, 'echo 0')),
      GhRateLimit,
    )
  })

  test('한도가 아닌 실패는 두 구현 모두 bash -c 명령 이름의 exit 실패다', async () => {
    const command = 'echo "gh: Resource not accessible (HTTP 403)" >&2; exit 1'
    const memory = new MemoryGitHub().failNext('pulls.unresolvedThreads', { kind: 'exit', stderr: 'gh: Resource not accessible (HTTP 403)\n' })
    for (const got of [await ghPort.pulls.unresolvedThreads(ref, pr, command), await memory.pulls.unresolvedThreads(ref, pr, command)]) {
      assert.equal(got.ok, false)
      assert.equal(!got.ok && got.failure.kind, 'exit')
      assert.equal(!got.ok && got.failure.command, `bash -c ${command}`)
    }
  })
})
