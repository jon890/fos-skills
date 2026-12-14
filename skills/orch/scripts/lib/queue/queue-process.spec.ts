// lib/queue/queue-process.ts 의 머지 큐 판정. 저장소는 임시 git 저장소와 그 워크트리다.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { isQueueCommand, repoArgOf, repoQueues } from './queue-process.ts'
import { turnFile } from './queue-turn.ts'

let tmp: string
let repo: string
let worktree: string
let other: string

function git(cwd: string, args: string[]): void {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: tmp } })
  assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`)
}

function init(dir: string): void {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'])
}

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'queue-process-')))
  repo = join(tmp, 'repo')
  other = join(tmp, 'other repo')
  worktree = join(tmp, 'wt')
  init(repo)
  init(other)
  git(repo, ['worktree', 'add', '-q', '-b', 'wt', worktree])
})
after(() => rmSync(tmp, { recursive: true, force: true }))

describe('isQueueCommand', () => {
  test('큐 스크립트 이름이 든 명령줄은 큐다', () => {
    assert.equal(isQueueCommand('node /p/skills/orch/scripts/queue/merge_queue.ts --repo /r 9'), true)
    assert.equal(isQueueCommand('node merge-with-finish.ts 9'), true)
    assert.equal(isQueueCommand('bash merge-queue.sh 9'), true)
    assert.equal(isQueueCommand('node orch-loop.ts --foreground'), false)
  })

  test('테스트 프로세스는 큐 이름이 들어도 큐가 아니다', () => {
    assert.equal(isQueueCommand('node --test skills/orch/tests/merge-with-finish.spec.ts'), false)
    assert.equal(isQueueCommand('node --test-concurrency=4 --test a.spec.ts b.spec.ts merge_queue.ts'), false)
    assert.equal(isQueueCommand('node /w/skills/orch/tests/merge_queue.spec.ts'), false)
    assert.equal(isQueueCommand('node /w/lib/merge-with-finish.test.ts'), false)
  })
})

describe('repoArgOf', () => {
  test('절대경로 --repo 는 주 checkout 으로 바꾼다. 워크트리도 같은 주 checkout 이다', () => {
    assert.equal(repoArgOf(`node merge_queue.ts --repo ${repo} 9`), repo)
    assert.equal(repoArgOf(`node merge_queue.ts --repo=${worktree} 9`), repo)
  })

  test('공백이 든 폴더는 뒤 낱말을 이어 찾는다', () => {
    assert.equal(repoArgOf(`node merge_queue.ts --repo ${other} --run r 9`), other)
  })

  test('--repo 가 없거나 상대경로이거나 없는 폴더면 null 이다', () => {
    assert.equal(repoArgOf('node merge_queue.ts 9'), null)
    assert.equal(repoArgOf('node merge_queue.ts --repo . 9'), null)
    assert.equal(repoArgOf(`node merge_queue.ts --repo ${join(tmp, 'missing')} 9`), null)
  })
})

describe('repoQueues', () => {
  test('같은 저장소의 큐만 고르고, 다른 저장소의 큐와 테스트 프로세스는 뺀다', () => {
    const list = [
      { pid: 1, command: `node merge-with-finish.ts --repo ${worktree} --run r 9` },
      { pid: 2, command: `node merge_queue.ts --repo ${other} 9` },
      { pid: 3, command: `node --test ${repo}/skills/orch/tests/merge_queue.spec.ts --repo ${repo}` },
      { pid: 4, command: 'node merge_queue.ts 9' },
      { pid: 5, command: 'node orch-loop.ts' },
    ]
    assert.deepEqual(
      repoQueues(list, repo).map((p) => p.pid),
      [1],
    )
    assert.deepEqual(
      repoQueues(list, other).map((p) => p.pid),
      [2],
    )
  })

  test('--repo 가 없어도 이 저장소에 그 pid 의 차례 기록이 있으면 이 저장소의 큐다', () => {
    const file = turnFile(repo, 4242)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ pid: 4242, prs: [9], pr: 9, phase: '체크 대기', since: new Date().toISOString(), held: [] }))
    try {
      const list = [{ pid: 4242, command: 'node merge_queue.ts 9' }]
      assert.deepEqual(
        repoQueues(list, repo).map((p) => p.pid),
        [4242],
      )
      assert.deepEqual(repoQueues(list, other), [])
    } finally {
      rmSync(file, { force: true })
    }
  })
})
