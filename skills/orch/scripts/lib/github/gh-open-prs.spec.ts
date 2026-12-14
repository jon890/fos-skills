import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { openPrSelection, openPrSnapshotArgs } from './gh-open-prs.ts'
import { PR_FIELDS as LOOP_PR_FIELDS } from '../../loop/steps/prs.ts'
import { run } from '../proc.ts'
import { fakeBin } from '../../../tests/fixtures/fake-bin.ts'

const module = fileURLToPath(new URL('./gh.ts', import.meta.url))
const row = (number: number, headRefName: string, baseRefName: string) => ({
  number,
  headRefName,
  baseRefName,
  title: `PR ${number}`,
  url: `https://github.com/o/r/pull/${number}`,
})

function invoke(cwd: string, env: NodeJS.ProcessEnv, args: string[], fresh = false): Promise<unknown> {
  const opts = { cwd, cache: !fresh }
  const code = `import { ghJson } from ${JSON.stringify(module)}; console.log(JSON.stringify(ghJson(${JSON.stringify(args)}, ${JSON.stringify(opts)})))`
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', code], { env })
    let out = ''
    let err = ''
    proc.stdout.on('data', (chunk) => {
      out += chunk
    })
    proc.stderr.on('data', (chunk) => {
      err += chunk
    })
    proc.on('error', reject)
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(err || String(code)))
      try {
        resolve(JSON.parse(out))
      } catch (error) {
        reject(error)
      }
    })
  })
}

test('서로 다른 워크트리에서 일반 목록과 head 및 base 조회를 해도 gh 는 한 번만 실행한다', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'orch-open-prs-'))
  const worktree = join(repo, 'other')
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  for (const args of [
    ['init', '-q'],
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial', '--allow-empty'],
    ['worktree', 'add', '-q', '--detach', worktree],
  ]) {
    const done = run(['git', '-C', repo, ...args])
    assert.equal(done.code, 0, done.stderr)
  }
  const fake = fakeBin(repo, 'gh', [{ stdout: JSON.stringify([row(3, 'fix', 'main'), row(2, 'feature', 'release'), row(1, 'feature', 'main')]) }])
  const env = { ...process.env, ORCH_DIR: undefined, GH: fake.path, ORCH_GH_CACHE: '1', ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const actual = await Promise.all([
    invoke(repo, env, ['pr', 'list', '--state', 'open', '--limit', '2', '--json', 'number,title']),
    invoke(worktree, env, ['pr', 'list', '--head', 'feature', '--limit', '1', '--json', 'number']),
    invoke(worktree, env, ['pr', 'list', '--base', 'main', '--json', 'number,baseRefName']),
  ])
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
  assert.deepEqual(
    fake.calls().map((call) => call.argv),
    [openPrSnapshotArgs],
  )
})

test('열린 PR 목록 한도 밖의 head 는 직접 찾고 판정 조회는 공유 목록을 건너뛴다', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'orch-open-prs-limit-'))
  t.after(() => rmSync(repo, { force: true, recursive: true }))
  const limit = Number(openPrSnapshotArgs[openPrSnapshotArgs.indexOf('--limit') + 1])
  const fields = openPrSnapshotArgs.at(-1)!
  const fake = fakeBin(repo, 'gh', [
    { args: [fields], stdout: JSON.stringify(Array.from({ length: limit }, (_, i) => row(i + 1, 'other', 'main'))) },
    { args: ['--head', 'feature'], stdout: '[{"number":41}]' },
    { stdout: '[{"number":42}]' },
  ])
  const env = { ...process.env, ORCH_DIR: join(repo, '.orch'), GH: fake.path, ORCH_GH_CACHE: '1', ORCH_GH_CACHE_TTL_SECONDS: undefined }
  const filtered = ['pr', 'list', '--head', 'feature', '--json', 'number']
  const plain = ['pr', 'list', '--json', 'number']
  assert.deepEqual(await invoke(repo, env, filtered), { ok: true, data: [{ number: 41 }] })
  assert.deepEqual(await invoke(repo, env, plain, true), { ok: true, data: [{ number: 42 }] })
  fake.setRules([{ stdout: '[{"number":43}]' }])
  assert.deepEqual(await invoke(repo, { ...env, ORCH_GH_CACHE: '0' }, plain), { ok: true, data: [{ number: 43 }] })
  assert.deepEqual(
    fake.calls().map((call) => call.argv),
    [openPrSnapshotArgs, filtered, plain, plain],
  )
})

test('상주 루프의 열린 PR 조회는 공유 목록에서 고를 수 있는 필드만 써서 따로 gh 를 부르지 않는다', () => {
  assert.notEqual(openPrSelection(['pr', 'list', '--state', 'open', '--limit', '200', '--json', LOOP_PR_FIELDS]), null)
})
