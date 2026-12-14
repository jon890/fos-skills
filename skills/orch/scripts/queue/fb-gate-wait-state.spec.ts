import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { copyRepo, git, gitEnv } from '../../../../modules/testkit/git.ts'
import { tempDir } from '../../../../modules/testkit/temp.ts'
import { HAS_TOOLS, spawnDone } from '../../tests/fixtures/merge-queue-fakes.ts'

// 머지 전 검사를 메모리 모델로 돌린다. git 은 임시 저장소의 실제 git 이다
const RUNNER = fileURLToPath(new URL('../../tests/fixtures/gate-memory-run.ts', import.meta.url))
const MERGE = 'b'.repeat(40)
const PASSED = [{ name: 'Tests', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2020-01-01T00:00:00Z' }]
const RUNNING = [{ name: 'Tests', status: 'IN_PROGRESS' }]
const PR_STATE = 'state,headRefOid,headRefName,baseRefName,mergeable,mergeCommit'

type Call = { method: string; args: unknown[] }

function setup(t: TestContext) {
  const tmp = tempDir('gate-wait-state-', t)
  const { dir } = copyRepo(join(tmp, 'work'))
  const head = git(dir, ['rev-parse', 'HEAD'])
  const portLog = join(tmp, 'port-calls.txt')
  const ghLog = join(tmp, 'gh-calls.txt')
  const state = join(tmp, 'state.json')
  const env = gitEnv({ ...process.env, ORCH_DIR: undefined, FAKE_STATE: state, FAKE_PORT_CALLS: portLog, FAKE_GH_CALLS: ghLog, GATE_REAL_GIT: '1', MERGE_QUEUE_SLEEP_SCALE: '0' })
  async function gate(fixture: Record<string, unknown>, flags: string[] = ['--wait'], threadsCmd = 'echo 0') {
    writeFileSync(portLog, '')
    writeFileSync(ghLog, '')
    writeFileSync(
      state,
      JSON.stringify({
        ...fixture,
        '1': {
          state: 'OPEN',
          headRefOid: head,
          headRefName: 'feat',
          baseRefName: 'main',
          mergeable: 'MERGEABLE',
          isCrossRepository: false,
          url: 'https://github.com/test/repo/pull/1',
          statusCheckRollup: RUNNING,
          ...(fixture['1'] as object),
        },
      }),
    )
    const result = await spawnDone([process.execPath, RUNNER, '1', '--repo', dir, '--required', 'Tests', '--threads-cmd', threadsCmd, ...flags], { env })
    assert.equal(readFileSync(ghLog, 'utf8'), '', `머지 전 검사가 gh 실행 파일을 띄웠다:\n${result.stdout}${result.stderr}`)
    const calls: Call[] = readFileSync(portLog, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [method, args] = line.split('\t')
        return { method, args: JSON.parse(args) as unknown[] }
      })
    return { ...result, calls }
  }
  return { dir, gate }
}

const called = (calls: Call[], method: string) => calls.some((call) => call.method === method)
const views = (calls: Call[], fields: string) => calls.filter((call) => call.method === 'pulls.view' && call.args[1] === fields).length

test('CI 를 기다리는 중 머지되면 남은 머지 전 조건을 읽지 않는다', { skip: !HAS_TOOLS }, async (t) => {
  const { gate } = setup(t)
  const result = await gate({ transition: { after: 4, pr: { state: 'MERGED', mergeable: 'UNKNOWN', mergeCommit: { oid: MERGE }, statusCheckRollup: PASSED } } })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout, `GATE-MERGED ${MERGE}\n`)
  assert.ok(called(result.calls, 'checks.rollup'), 'CI 상태를 읽지 않았다')
  assert.equal(views(result.calls, 'mergeable') + views(result.calls, 'body'), 0, '머지된 뒤 남은 조건(충돌 여부, 본문)을 읽었다')
})

test('기다릴 때 기준 브랜치 합치기만 따라가고 새 작업 커밋은 실패로 알린다', { skip: !HAS_TOOLS }, async (t) => {
  const { dir, gate } = setup(t)
  const commitFile = (name: string) => {
    writeFileSync(join(dir, name), name)
    git(dir, ['add', name])
    git(dir, ['commit', '-m', name])
  }
  git(dir, ['branch', 'feat'])
  commitFile('base.txt')
  git(dir, ['push', 'origin', 'main'])
  git(dir, ['switch', 'feat'])
  git(dir, ['merge', '--no-ff', '--no-edit', 'main'])
  const updated = git(dir, ['rev-parse', 'HEAD'])
  const baseMerge = await gate({ transition: { after: 4, pr: { headRefOid: updated, statusCheckRollup: PASSED } } })
  assert.equal(baseMerge.code, 0, baseMerge.stdout + baseMerge.stderr)
  assert.match(baseMerge.stdout, /^GATE-OK 1$/m)

  commitFile('feature.txt')
  const pushed = git(dir, ['rev-parse', 'HEAD'])
  const additionalWork = await gate({ transition: { after: 4, pr: { headRefOid: pushed, statusCheckRollup: PASSED } } })
  assert.equal(additionalWork.code, 1, additionalWork.stdout + additionalWork.stderr)
  assert.match(additionalWork.stdout, /^GATE-FAIL 1\n  검사 중 HEAD 가 바뀌었다/m)
})

test('충돌이면 CI 조회 전에 충돌 파일을 알린다', { skip: !HAS_TOOLS }, async (t) => {
  const { dir, gate } = setup(t)
  git(dir, ['branch', 'feat'])
  for (const [branch, contents] of [
    ['main', 'base'],
    ['feat', 'head'],
  ]) {
    git(dir, ['switch', branch])
    writeFileSync(join(dir, 'conflicting.txt'), contents)
    git(dir, ['add', 'conflicting.txt'])
    git(dir, ['commit', '-m', contents])
  }
  const head = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['push', 'origin', 'main', 'feat'])
  const result = await gate({ '1': { mergeable: 'CONFLICTING', headRefOid: head } })
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stdout, /^GATE-FAIL 1\n  .*충돌 파일: conflicting\.txt$/m)
  assert.ok(!called(result.calls, 'checks.rollup'), '충돌인데 CI 상태를 읽었다')
})

test('PR 상태를 읽는 중 연결이 끊기면 재실행 안내와 종료 코드 3을 낸다', { skip: !HAS_TOOLS }, async (t) => {
  const { gate } = setup(t)
  for (const stderr of [
    'Post "https://api.github.com/graphql": dial tcp: i/o timeout',
    'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host',
    'gh: connection reset',
  ]) {
    const result = await gate({ error: { at: PR_STATE, stderr } }, [])
    assert.equal(result.code, 3, result.stdout + result.stderr)
    assert.match(result.stdout, /^GATE-PENDING 1\n  GitHub 에 연결하지 못했다\. 같은 명령을 전경으로 다시 실행한다/m)
    assert.doesNotMatch(result.stderr, /NETWORK-WAIT/)
  }
})

test('대기 중 연결이 돌아오면 검사를 끝내고 장애가 계속되면 전체 한도에서 멈춘다', { skip: !HAS_TOOLS }, async (t) => {
  const { gate } = setup(t)
  const error = { at: PR_STATE, stderr: 'Post "https://api.github.com/graphql": dial tcp: i/o timeout' }
  const recovered = await gate({ '1': { statusCheckRollup: PASSED }, error: { ...error, once: true } })
  assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr)
  assert.match(recovered.stdout, /^GATE-OK 1$/m)
  assert.match(recovered.stderr, /NETWORK-WAIT 1/)

  const offline = await gate({ error }, ['--wait', '--max-wait', '15', '--poll-min-sec', '10', '--poll-max-sec', '10'])
  assert.equal(offline.code, 3, offline.stdout + offline.stderr)
  assert.match(offline.stdout, /^GATE-PENDING 1\n  GitHub 에 연결하지 못했다/m)
  assert.equal(views(offline.calls, PR_STATE), 2)
})

for (const [label, stderr] of [
  ['권한이 없는', 'gh: Resource not accessible (HTTP 403)'],
  ['존재하지 않는', 'GraphQL: Could not resolve to a PullRequest with the number of 1.'],
]) {
  test(`${label} PR 조회는 대기 없이 종료 코드 1로 끝낸다`, { skip: !HAS_TOOLS }, async (t) => {
    const { gate } = setup(t)
    const result = await gate({ error: { at: PR_STATE, stderr } })
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /^GATE-FAIL 1\n  PR 상태 조회 실패/m)
    assert.doesNotMatch(result.stderr, /NETWORK-WAIT/)
  })
}

test('GraphQL 한도는 초기화 시각을 내고 --wait 에서는 다시 조회한다', { skip: !HAS_TOOLS }, async (t) => {
  const { gate } = setup(t)
  const reset = Math.floor(Date.now() / 1000) + 90
  const fixture = {
    '1': { statusCheckRollup: PASSED },
    error: { at: 'statusCheckRollup,headRefOid', stderr: 'GraphQL: API rate limit already exceeded', once: true },
    resources: { core: { remaining: 7, reset: reset + 10 }, graphql: { remaining: 0, reset } },
  }
  const immediate = await gate(fixture, [])
  assert.equal(immediate.code, 3, immediate.stderr)
  assert.match(immediate.stdout, /^GATE-PENDING 1\n  GitHub API 한도 초과/)
  assert.ok(immediate.stdout.includes(new Date(reset * 1000).toISOString()), immediate.stdout)
  assert.doesNotMatch(immediate.stdout, /GATE-FAIL/)

  const budget = await gate(fixture, ['--wait', '--max-wait', '10'])
  assert.equal(budget.code, 3, budget.stderr)
  assert.doesNotMatch(budget.stderr, /API-WAIT/)

  const retry = await gate(fixture)
  assert.equal(retry.code, 0, retry.stdout + retry.stderr)
  assert.match(retry.stderr, /API-WAIT 1 GitHub API 한도 초과/)
  assert.match(retry.stdout, /^GATE-OK 1$/m)
})

test('리뷰 스레드와 REST 의 한도 오류를 일반 조회 실패와 구분한다', { skip: !HAS_TOOLS }, async (t) => {
  const { gate } = setup(t)
  const passed = { '1': { statusCheckRollup: PASSED } }
  const threads = await gate(passed, [], 'echo "gh: API rate limit already exceeded" >&2; exit 1')
  assert.equal(threads.code, 3, threads.stdout + threads.stderr)
  assert.match(threads.stdout, /^GATE-PENDING 1/m)

  const rest = await gate({ ...passed, error: { at: 'repos/test/repo/pulls/1/files?per_page=100', stderr: 'gh: secondary rate limit (HTTP 403)\nRetry-After: 120' } }, [])
  assert.equal(rest.code, 3, rest.stdout + rest.stderr)
  assert.match(rest.stdout, /^GATE-PENDING 1\n  .*초기화 시각/m)
  assert.ok(!called(rest.calls, 'checks.rateLimitReset'), '초기화 시각이 오류에 있는데 한도 조회를 했다')

  const denied = await gate(passed, [], 'echo "gh: Resource not accessible (HTTP 403)" >&2; exit 1')
  assert.equal(denied.code, 1, denied.stdout + denied.stderr)
  assert.match(denied.stdout, /^GATE-FAIL 1\n  스레드 조회 실패/m)
})
