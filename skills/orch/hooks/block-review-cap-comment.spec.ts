// worker 터미널이 재리뷰 상한에 닿은 PR에 설정의 요청 댓글을 다는 호출을 막는지 본다.
// 회차를 읽지 못하거나 worker 가 아니면 막지 않는다.
// 훅은 GitHub 포트의 메모리 모델로 돈다(fixtures/github-memory-main.ts). Orca 는 가짜 실행 파일이다.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../../../modules/testkit/temp.ts'
import { bodyMatchesRequest, reviewCommentPosts } from './block-review-cap-comment.ts'
import { BOT, BOT_SETTING, receipt } from '../tests/fixtures/codex-review.ts'
import { fakeBin, type FakeBin } from '../tests/fixtures/fake-bin.ts'
import type { MemorySpec } from '../tests/fixtures/github-memory-main.ts'

// 훅을 GitHub 포트의 메모리 모델로 돌리는 같은 프로세스 실행기
const RUNNER = fileURLToPath(new URL('../tests/fixtures/github-memory-main.ts', import.meta.url))
const HOOK = new URL('./block-review-cap-comment.ts', import.meta.url)
const HANDLE = 'term-worker'
const REQUEST = '@codex review'

test('요청 댓글은 본문 전체나 한 줄이 같을 때만 맞고 명령에서 PR 과 본문을 읽는다', (t) => {
  const cwd = tempDir('review-cap-hook-', t)
  const bodyFile = join(cwd, 'body.txt')
  writeFileSync(bodyFile, `${REQUEST}\n`)
  assert.equal(bodyMatchesRequest(REQUEST, [REQUEST]), true)
  assert.equal(bodyMatchesRequest(`${REQUEST}\n\n<!-- orch-bot-review-request:abc -->`, [REQUEST]), true)
  assert.equal(bodyMatchesRequest(`please ${REQUEST}`, [REQUEST]), false)
  assert.equal(bodyMatchesRequest(`${REQUEST} please`, [REQUEST]), false)
  const posts = (command: string) => reviewCommentPosts(command, cwd)
  assert.deepEqual(
    posts(`gh pr comment --body '${REQUEST}' 12`).map((post) => ({ pr: post.pr, bodies: post.bodies })),
    [{ pr: '12', bodies: [REQUEST] }],
  )
  assert.deepEqual(
    posts(`gh pr comment 12 --body '${REQUEST}'`).map((post) => post.pr),
    ['12'],
  )
  const fromFile = posts(`gh pr comment --body-file ${bodyFile} 12`)
  assert.deepEqual(
    fromFile.map((post) => post.bodies),
    [[`${REQUEST}\n`]],
  )
  assert.equal(bodyMatchesRequest(fromFile[0].bodies[0], [REQUEST]), true)
  assert.deepEqual(posts(`echo gh pr comment 12 --body '${REQUEST}'`), [])
  assert.deepEqual(posts('gh api repos/o/r/issues/12/comments'), [])
  assert.deepEqual(
    posts(`gh api -X POST repos/o/r/issues/12/comments -f body='${REQUEST}'`).map((post) => ({ pr: post.pr, bodies: post.bodies })),
    [{ pr: '12', bodies: [REQUEST] }],
  )
  assert.deepEqual(
    posts(`gh api --method POST repos/o/r/pulls/12/comments -f 'body=${REQUEST}'`).map((post) => post.bodies),
    [[REQUEST]],
  )
  assert.deepEqual(
    posts(`gh api -X POST -fbody='${REQUEST}' https://github.test/repos/o/r/issues/12/comments`).map((post) => post.pr),
    ['12'],
  )
  // 메서드를 적지 않아도 필드 인자가 있으면 gh api 는 POST 로 보낸다. GET 을 적으면 댓글을 달지 않는다.
  assert.deepEqual(
    posts(`gh api repos/o/r/issues/12/comments -f body='${REQUEST}'`).map((post) => post.pr),
    ['12'],
  )
  assert.deepEqual(
    posts(`gh api repos/o/r/issues/12/comments -fbody='${REQUEST}'`).map((post) => post.pr),
    ['12'],
  )
  assert.deepEqual(posts(`gh api -X GET repos/o/r/issues/12/comments -f body='${REQUEST}'`), [])
  // 다른 저장소에 다는 댓글은 그 저장소를 남겨 같은 PR 의 회차를 조회하게 한다.
  const repoOf = (command: string) => posts(command).map((post) => ({ pr: post.pr, repo: post.repo }))
  assert.deepEqual(repoOf(`gh pr comment 12 --body '${REQUEST}'`), [{ pr: '12', repo: null }])
  assert.deepEqual(repoOf(`gh pr comment 12 --repo other/repo --body '${REQUEST}'`), [{ pr: '12', repo: 'other/repo' }])
  assert.deepEqual(repoOf(`gh pr comment -R=other/repo 12 --body '${REQUEST}'`), [{ pr: '12', repo: 'other/repo' }])
  assert.deepEqual(repoOf(`gh pr comment https://ghe.test/o2/r2/pull/7 --body '${REQUEST}'`), [{ pr: '7', repo: 'ghe.test/o2/r2' }])
  assert.deepEqual(repoOf(`gh api repos/o/r/issues/12/comments -f body='${REQUEST}'`), [{ pr: '12', repo: 'o/r' }])
  assert.deepEqual(repoOf(`gh api --hostname ghe.test repos/o/r/issues/12/comments -f body='${REQUEST}'`), [{ pr: '12', repo: 'ghe.test/o/r' }])
  assert.deepEqual(repoOf(`gh api https://api.github.com/repos/o/r/issues/12/comments -f body='${REQUEST}'`), [{ pr: '12', repo: 'github.com/o/r' }])
  assert.deepEqual(repoOf(`gh api 'repos/{owner}/{repo}/issues/12/comments' -f body='${REQUEST}'`), [{ pr: '12', repo: null }])
  // --input 파일로 보내는 요청 본문도 JSON 의 body 를 읽어 검사한다.
  const inputFile = join(cwd, 'body.json')
  writeFileSync(inputFile, JSON.stringify({ body: REQUEST }))
  assert.deepEqual(
    posts(`gh api -X POST repos/o/r/issues/12/comments --input ${inputFile}`).map((post) => ({ pr: post.pr, bodies: post.bodies })),
    [{ pr: '12', bodies: [REQUEST] }],
  )
  assert.deepEqual(
    posts(`gh api repos/o/r/issues/12/comments --input=${inputFile}`).map((post) => post.bodies),
    [[REQUEST]],
  )
  const stdinInput = posts('gh api repos/o/r/issues/12/comments --input -')
  assert.equal(stdinInput.length, 1)
  assert.equal(stdinInput[0].uncertain, true)
  // cd 뒤 상대 경로의 본문 파일은 cd 한 폴더 기준으로 읽는다. cd 대상을 모르면 본문을 모른다고 남긴다.
  mkdirSync(join(cwd, 'repo'))
  writeFileSync(join(cwd, 'repo', 'req.txt'), `${REQUEST}\n`)
  const moved = posts('cd repo && gh pr comment 12 --body-file req.txt')
  assert.deepEqual(
    moved.map((post) => ({ bodies: post.bodies, cwd: post.cwd })),
    [{ bodies: [`${REQUEST}\n`], cwd: join(cwd, 'repo') }],
  )
  assert.deepEqual(
    posts(`cd ${join(cwd, 'repo')}; gh pr comment 12 --body-file req.txt`).map((post) => post.bodies),
    [[`${REQUEST}\n`]],
  )
  const unknownDir = posts('cd "$DIR" && gh pr comment 12 --body-file req.txt')
  assert.equal(unknownDir.length, 1)
  assert.deepEqual(unknownDir[0].bodies, [])
  assert.equal(unknownDir[0].uncertain, true)
  // 브랜치 이름도 선택자로 남기고, 선택자를 생략하면 지금 브랜치의 PR 로 본다.
  assert.deepEqual(repoOf(`gh pr comment feature/review-cap --body '${REQUEST}'`), [{ pr: 'feature/review-cap', repo: null }])
  assert.deepEqual(repoOf(`gh pr comment --body '${REQUEST}'`), [{ pr: '', repo: null }])
  const variable = posts('gh pr comment 12 --body "$BODY"')
  assert.equal(variable.length, 1)
  assert.deepEqual(variable[0].bodies, [])
  assert.equal(variable[0].uncertain, true)
})

test('재리뷰 상한 댓글 훅을 Bash 훅에 등록한다', () => {
  const config = JSON.parse(readFileSync(new URL('./hooks.json', import.meta.url), 'utf8'))
  assert.ok(
    config.hooks.PreToolUse.some(
      (entry: { matcher?: string; hooks?: { command?: string }[] }) => entry.matcher === 'Bash' && entry.hooks?.some((hook) => hook.command?.includes('block-review-cap-comment.ts')),
    ),
  )
})

// 회차는 앞 영수증에 P1 지적이 있던 재리뷰만 센다. 마지막 영수증을 뺀 커밋마다 고친 P1 스레드를 둔다
function fixedFindings(commits: string[]) {
  return commits.slice(0, -1).map((oid, index) => ({
    id: `T${index}`,
    isResolved: true,
    comments: { nodes: [{ id: `T${index}-c`, author: BOT, createdAt: '2026-01-01T00:00:00Z', body: '![P1 Badge] 고칠 것', originalCommit: { oid } }] },
  }))
}

// 메모리 모델의 봇 리뷰 노드(MemoryReviews). 커밋마다 영수증을 둔다
function snapshot(head: string, commits: string[]) {
  const comments = commits.map((oid, index) => receipt(oid, `2026-01-0${index + 1}T00:00:00Z`))
  return {
    pr: { headRefOid: head, state: 'OPEN', isDraft: false, commits: { nodes: commits.map((oid) => ({ commit: { oid } })) } },
    comments,
    reviews: [],
    reviewThreads: fixedFindings(commits),
    timelineItems: [],
  }
}

type Bin = { cwd: string; memory: MemorySpec; gh: { calls: () => string[] }; orca: FakeBin; orch: string }

function harness(t: TestContext, rounds: number) {
  const cwd = tempDir('review-cap-hook-', t)
  const commits = Array.from({ length: rounds }, (_, index) => String.fromCharCode(97 + index).repeat(40))
  const head = commits[commits.length - 1]
  const orch = join(cwd, '.orch')
  mkdirSync(orch, { recursive: true })
  writeFileSync(
    join(orch, 'config.json'),
    JSON.stringify({
      queue: { auto_review: { trusted_bots: [{ ...BOT_SETTING, request_comment: REQUEST }], max_rounds: 4 } },
    }),
  )
  // GitHub 은 메모리 모델이다(fixtures/github-memory-main.ts). 번호 없는 pr view 는 PR 12 를 고른다
  const memory: MemorySpec = {
    state: { prs: { 12: { headRefOid: head, url: 'https://github.test/o/r/pull/12' } }, reviews: { 12: snapshot(head, commits) } },
    currentPr: '12',
  }
  const callsFile = join(cwd, 'memory-calls')
  // 마지막 실행에서 메모리 모델이 받은 GitHub 호출(`<메서드> <인자>` 줄)
  const gh = { calls: () => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean) : []) }
  const orca = fakeBin(cwd, 'orca', [
    { args: ['worker-list'], stdout: JSON.stringify({ ok: true, result: { workers: [{ agentTerminalHandle: HANDLE, dispatchId: 'ctx', runId: 'run' }], page: {}, scope: { source: 'all' } } }) },
    { code: 1, stderr: 'unexpected orca' },
  ])
  return { cwd, memory, gh, orca, orch }
}

function invoke(command: string, bin: Bin, handle: string | null = HANDLE) {
  const memoryFile = join(bin.cwd, 'memory.json')
  const ghArgv = join(bin.cwd, 'gh-argv')
  writeFileSync(memoryFile, JSON.stringify(bin.memory))
  rmSync(join(bin.cwd, 'memory-calls'), { force: true })
  const env: NodeJS.ProcessEnv = { ...process.env, ORCA: bin.orca.path, ORCH_DIR: bin.orch, GITHUB_MEMORY: memoryFile, GITHUB_MEMORY_CALLS: join(bin.cwd, 'memory-calls'), FAKE_GH_CALLS: ghArgv }
  if (handle) env.ORCA_TERMINAL_HANDLE = handle
  else delete env.ORCA_TERMINAL_HANDLE
  const result = spawnSync(process.execPath, [RUNNER, fileURLToPath(HOOK)], {
    encoding: 'utf8',
    input: JSON.stringify({ cwd: bin.cwd, tool_name: 'Bash', tool_input: { command } }),
    env,
  })
  assert.equal(result.status, 0, result.stderr)
  // 포트를 거치지 않은 gh 호출은 없어야 한다
  assert.equal(existsSync(ghArgv) ? readFileSync(ghArgv, 'utf8') : '', '')
  return result.stdout
}

test('훅은 상한에 닿은 PR의 요청 댓글을 막는다', (t) => {
  const bin = harness(t, 4)
  const output = JSON.parse(invoke(`gh pr comment 12 --body '${REQUEST}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, 'deny')
  assert.match(output.permissionDecisionReason, /재리뷰 4\/4회차가 상한에 닿았다/)
  assert.match(output.permissionDecisionReason, /ask 로 넘기고/)
  assert.ok(
    bin.gh.calls().some((call) => call.startsWith('pulls.reviews ')),
    bin.gh.calls().join('\n'),
  )
})

test('훅은 다른 저장소에 다는 요청 댓글이면 그 저장소의 PR 회차를 조회한다', (t) => {
  const bin = harness(t, 4)
  const output = JSON.parse(invoke(`gh pr comment 12 --repo other/repo --body '${REQUEST}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, 'deny')
  const view = bin.gh.calls().find((call) => call.startsWith('pulls.viewJson '))
  assert.ok(view)
  assert.match(view, /^pulls\.viewJson 12 headRefOid,url,number \{"repo":"other\/repo",/)
})

test('훅은 PR 선택자를 생략한 요청 댓글이면 지금 브랜치 PR 의 회차로 막는다', (t) => {
  const bin = harness(t, 4)
  const output = JSON.parse(invoke(`gh pr comment --body '${REQUEST}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, 'deny')
  assert.match(output.permissionDecisionReason, /PR #12 재리뷰 4\/4회차/)
  const view = bin.gh.calls().find((call) => call.startsWith('pulls.viewJson '))
  assert.ok(view)
  assert.match(view, /^pulls\.viewJson null headRefOid,url,number /)
})

test('훅은 cd 뒤 상대 경로 본문 파일로 다는 요청 댓글도 막는다', (t) => {
  const bin = harness(t, 4)
  mkdirSync(join(bin.cwd, 'sub'))
  writeFileSync(join(bin.cwd, 'sub', 'req.txt'), `${REQUEST}\n`)
  const output = JSON.parse(invoke('cd sub && gh pr comment 12 --body-file req.txt', bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, 'deny')
  assert.match(output.permissionDecisionReason, /재리뷰 4\/4회차가 상한에 닿았다/)
})

test('훅은 상한 전의 요청 댓글을 막지 않는다', (t) => {
  const bin = harness(t, 3)
  assert.equal(invoke(`gh pr comment --body '${REQUEST}' 12`, bin), '')
})

test('훅은 회차를 읽지 못하면 요청 댓글을 막지 않는다', (t) => {
  const bin = harness(t, 4)
  bin.memory.failures = { 'pulls.reviews': [{ kind: 'exit', code: 1, stderr: 'graphql down' }] }
  assert.equal(invoke(`gh api -X POST repos/o/r/issues/12/comments -f body='${REQUEST}'`, bin), '')
})

test('훅은 worker 가 아니거나 요청 댓글이 아니면 막지 않고 조회하지 않는다', (t) => {
  const bin = harness(t, 4)
  assert.equal(invoke(`gh pr comment 12 --body '${REQUEST}'`, bin, null), '')
  assert.equal(bin.orca.calls().length, 0)
  assert.equal(bin.gh.calls().length, 0)
  bin.orca.setRules([{ args: ['worker-list'], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {}, scope: { source: 'all' } } }) }])
  assert.equal(invoke(`gh pr comment 12 --body '${REQUEST}'`, bin), '')
  assert.equal(bin.gh.calls().length, 0)
  assert.equal(invoke("gh pr comment 12 --body '다른 댓글'", bin), '')
  assert.equal(bin.orca.calls().length, 1)
  assert.equal(bin.gh.calls().length, 0)
})

test('훅은 worker 가 코디네이터 확인 표지를 담은 댓글을 다는 호출을 막고 PR 을 조회하지 않는다', (t) => {
  const bin = harness(t, 4)
  const body = `<!-- orch-review-cap-confirm:${'d'.repeat(40)} --> 확인했다`
  const output = JSON.parse(invoke(`gh pr comment 12 --body '${body}'`, bin)).hookSpecificOutput
  assert.equal(output.permissionDecision, 'deny')
  assert.match(output.permissionDecisionReason, /코디네이터만 단다/)
  assert.equal(bin.gh.calls().length, 0)
})

test('훅은 worker 가 아닌 터미널(코디네이터)의 확인 표지 댓글을 막지 않는다', (t) => {
  const bin = harness(t, 4)
  const body = `<!-- orch-review-cap-confirm:${'d'.repeat(40)} --> 확인했다`
  assert.equal(invoke(`gh pr comment 12 --body '${body}'`, bin, null), '')
  bin.orca.setRules([{ args: ['worker-list'], stdout: JSON.stringify({ ok: true, result: { workers: [], page: {}, scope: { source: 'all' } } }) }])
  assert.equal(invoke(`gh pr comment 12 --body '${body}'`, bin), '')
  assert.equal(bin.gh.calls().length, 0)
})
