// 열린 PR 목록 한 벌을 여러 조회가 나눠 쓰는지 본다. gh 와 git 은 가짜로 답하고 프로세스를 띄우지 않는다.
// 여러 프로세스가 동시에 부를 때 하나만 gh 를 실행하는 것은 잠금(운영체제의 mkdir)으로 본다. 여기서는 같은 프로세스에서 차례로 부른다

import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryGit } from '../../../../../modules/testkit/git-memory.ts'
import { inProcess } from '../../../tests/helpers/in-process.ts'
import { openPrSelection, openPrSnapshotArgs } from './gh-open-prs.ts'
import { ghJson } from './gh.ts'
import { PR_FIELDS as LOOP_PR_FIELDS } from '../../loop/steps/prs.ts'
import type { RunOptions, RunResult, Runner } from '../proc.ts'

const row = (number: number, headRefName: string, baseRefName: string) => ({
  number,
  headRefName,
  baseRefName,
  title: `PR ${number}`,
  url: `https://github.com/o/r/pull/${number}`,
})

// gh 가짜. 받은 인자(gh 뒤)로 출력을 정한다. git 은 mem 이 있으면 그 가짜가, 없으면 저장소 밖으로 답한다
type Fake = { calls: string[][]; answer: (args: string[]) => string; mem?: MemoryGit }
function runnerOf(fake: Fake) {
  return (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
    if (argv[0] === 'git') {
      if (fake.mem) return fake.mem.run(argv.slice(1), { cwd: opts.cwd })
      return { code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', timedOut: false }
    }
    if (argv[0] !== 'gh') return refuse(argv, opts)
    fake.calls.push(argv.slice(1))
    return { code: 0, stdout: fake.answer(argv.slice(1)), stderr: '', timedOut: false }
  }
}

async function invoke(fake: Fake, cwd: string, env: Record<string, string | undefined>, args: string[], fresh = false): Promise<unknown> {
  let got: unknown
  const result = await inProcess(
    () => {
      got = ghJson(args, { cwd, cache: !fresh })
      return 0
    },
    { runner: runnerOf(fake), env: { GH: 'gh', ...env } },
  )
  assert.equal(result.code, 0, result.stderr)
  return got
}

test('서로 다른 워크트리에서 일반 목록과 head 및 base 조회를 해도 gh 는 한 번만 실행한다', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'orch-open-prs-')))
  const worktree = join(repo, 'other')
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const mem = new MemoryGit()
  for (const args of [
    ['init', '-q'],
    ['commit', '-q', '-m', 'initial', '--allow-empty'],
    ['worktree', 'add', '-q', '--detach', worktree],
  ]) {
    const done = mem.run(['-C', repo, ...args])
    assert.equal(done.code, 0, done.stderr)
  }
  const fake: Fake = { calls: [], mem, answer: () => JSON.stringify([row(3, 'fix', 'main'), row(2, 'feature', 'release'), row(1, 'feature', 'main')]) }
  const env = { ORCH_DIR: undefined, ORCH_GH_CACHE: '1', ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const actual = [
    await invoke(fake, repo, env, ['pr', 'list', '--state', 'open', '--limit', '2', '--json', 'number,title']),
    await invoke(fake, worktree, env, ['pr', 'list', '--head', 'feature', '--limit', '1', '--json', 'number']),
    await invoke(fake, worktree, env, ['pr', 'list', '--base', 'main', '--json', 'number,baseRefName']),
  ]
  assert.deepEqual(actual, [
    {
      ok: true,
      data: [
        { number: 3, title: 'PR 3' },
        { number: 2, title: 'PR 2' },
      ],
    },
    { ok: true, data: [{ number: 2 }] },
    {
      ok: true,
      data: [
        { number: 3, baseRefName: 'main' },
        { number: 1, baseRefName: 'main' },
      ],
    },
  ])
  assert.deepEqual(fake.calls, [openPrSnapshotArgs])
})

test('열린 PR 목록 한도 밖의 head 는 직접 찾고 판정 조회는 공유 목록을 건너뛴다', async (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'orch-open-prs-limit-')))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const limit = Number(openPrSnapshotArgs[openPrSnapshotArgs.indexOf('--limit') + 1])
  const fields = openPrSnapshotArgs.at(-1)!
  let plainAnswer = '[{"number":42}]'
  const fake: Fake = {
    calls: [],
    answer: (args) => {
      if (args.includes(fields)) return JSON.stringify(Array.from({ length: limit }, (_, i) => row(i + 1, 'other', 'main')))
      if (args.includes('--head') && args.includes('feature')) return '[{"number":41}]'
      return plainAnswer
    },
  }
  const env = { ORCH_DIR: join(repo, '.orch'), ORCH_GH_CACHE: '1', ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const filtered = ['pr', 'list', '--head', 'feature', '--json', 'number']
  const plain = ['pr', 'list', '--json', 'number']
  assert.deepEqual(await invoke(fake, repo, env, filtered), { ok: true, data: [{ number: 41 }] })
  assert.deepEqual(await invoke(fake, repo, env, plain, true), { ok: true, data: [{ number: 42 }] })
  plainAnswer = '[{"number":43}]'
  assert.deepEqual(await invoke(fake, repo, { ...env, ORCH_GH_CACHE: '0' }, plain), { ok: true, data: [{ number: 43 }] })
  assert.deepEqual(fake.calls, [openPrSnapshotArgs, filtered, plain, plain])
})

test('상주 루프의 열린 PR 조회는 공유 목록에서 고를 수 있는 필드만 써서 따로 gh 를 부르지 않는다', () => {
  assert.notEqual(openPrSelection(['pr', 'list', '--state', 'open', '--limit', '200', '--json', LOOP_PR_FIELDS]), null)
})
