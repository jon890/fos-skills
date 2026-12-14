// migrate-hooks.ts 를 임시 저장소에서 미리보기와 --apply 로 돌린다. 만든 핸들러는 lib/coordinator/events.ts 의 fire 로 돌려 본다.
//
// pgrep 은 가짜를 쓴다. 가짜 pgrep 은 pgrep -f 처럼 마지막 인자의 정규식을 FAKE_PS 의 줄(`<pid> <명령줄>`)에 맞춰 맞는 줄을 낸다.
// 그래서 명령이 넘긴 정규식이 실제로 어떤 명령줄을 잡는지 본다. FAKE_PGREP_FAILS=1 이면 종료 코드 3 이다.
// 가짜 orca 는 dispatch 와 worker 를 막지 않는지 볼 때만 쓴다. FAKE_ORCA_FAILS=1 이면 실패한다.
// Orca 와 GitHub, 사용자 저장소에는 닿지 않는다.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fire } from '../lib/coordinator/events.ts'
import { spawnDone, writeNodeBin } from '../../tests/fixtures/merge-queue-fakes.ts'
import type { Done } from '../../tests/fixtures/merge-queue-fakes.ts'
import { GIT_ISOLATION } from '../../../../modules/testkit/git.ts'

const SCRIPT = fileURLToPath(new URL('./migrate-hooks.ts', import.meta.url))
const CONFIG_ENTRY = fileURLToPath(new URL('../../bin/orch.ts', import.meta.url))
const OWN_SCRIPTS = fileURLToPath(new URL('..', import.meta.url))

const FAKE_ORCA = `const fs = require('node:fs')
if (process.env.FAKE_ORCA_FAILS === '1') process.exit(1)
const say = (value) => fs.writeSync(1, JSON.stringify(value) + '\\n')
if (process.argv.includes('repo') && process.argv.includes('list')) say({ ok: true, result: { repos: JSON.parse(process.env.FAKE_REPOS || '[]') } })
else if (process.argv.includes('task-list')) say({ ok: true, result: { tasks: JSON.parse(process.env.FAKE_TASKS || '[]') } })
else say({ ok: true, result: { workers: JSON.parse(process.env.FAKE_WORKERS || '[]'), scope: { source: 'all' } } })
`
const FAKE_PGREP = `const fs = require('node:fs')
if (process.env.FAKE_PGREP_SIGNAL) fs.writeFileSync(process.env.FAKE_PGREP_SIGNAL, 'ready')
if (process.env.FAKE_PGREP_FAILS === '1') process.exit(3)
const pattern = new RegExp(process.argv[process.argv.length - 1])
const lines = (process.env.FAKE_PS || '').split('\\n').filter((line) => line && pattern.test(line))
for (const line of lines) fs.writeSync(1, line + '\\n')
process.exit(lines.length > 0 ? 0 : 1)
`

// 이 파일의 fire 가 쓰는 ORCH_DIR 을 비워 임시 저장소의 .orch 를 보게 한다
const savedOrchDir = process.env.ORCH_DIR
let bin = ''
before(() => {
  delete process.env.ORCH_DIR
  bin = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-hooks-bin-')))
  writeNodeBin(bin, 'orca', FAKE_ORCA)
  writeNodeBin(bin, 'pgrep', FAKE_PGREP)
})

test('설정 잠금 대기 뒤 최신 값을 보존한다', async (t) => {
  const c = setup(t)
  const old = { queue: { before: 'echo old' } }
  const config = c.write('.orch/config.json', JSON.stringify(old))
  const lock = `${config}.lock`
  writeFileSync(lock, 'parent')
  const signal = join(c.tmp, 'reached')
  let settled = false
  const pending = c.migrate(['--apply'], { env: { FAKE_PGREP_SIGNAL: signal } }).finally(() => {
    settled = true
  })
  const deadline = Date.now() + 10000
  while (!existsSync(signal) && !settled && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(existsSync(signal), true, '설정을 읽은 뒤 이전 시작 지점에 도달해야 한다')
  await new Promise((resolve) => setTimeout(resolve, 250))
  // 잠금이 없는 옛 쓰기는 여기서 먼저 끝나거나 원본을 바꾼다.
  assert.equal(settled, false, '부모가 쥔 잠금을 기다려야 한다')
  assert.deepEqual(readJson(config), old)
  writeFileSync(config, JSON.stringify({ ...old, routing: { review_author: 'new' } }))
  const setter = spawnDone([process.execPath, CONFIG_ENTRY, 'config', 'set', 'pipeline.tick_sec', '60', '--json', '--repo', c.repo], {
    env: { ...c.env, ORCH_SCRIPTS_DIR: OWN_SCRIPTS },
    cwd: c.repo,
  })
  unlinkSync(lock)
  const [, done] = await Promise.all([pending, setter])
  assert.equal(done.code, 0, done.stderr)
  const fresh = readJson(config)
  assert.deepEqual(fresh.routing, { review_author: 'new' })
  assert.deepEqual(fresh.pipeline, { tick_sec: 60 })
  assert.equal(fresh.queue.before, undefined)
})

after(() => {
  if (savedOrchDir !== undefined) process.env.ORCH_DIR = savedOrchDir
  rmSync(bin, { recursive: true, force: true })
})

type Ctx = {
  tmp: string
  repo: string
  env: NodeJS.ProcessEnv
  sh: (...cmd: string[]) => string
  write: (rel: string, text: string) => string
  migrate: (args: string[], opts?: { code?: number; env?: Record<string, string>; repo?: string }) => Promise<Done>
}

function setup(t: TestContext): Ctx {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'migrate-hooks-')))
  t.after(() => {
    // 실패한 테스트가 권한을 바꾼 폴더도 지울 수 있게 되돌린다
    spawnSync('chmod', ['-R', 'u+rwx', tmp])
    rmSync(tmp, { recursive: true, force: true })
  })
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...GIT_ISOLATION,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    ORCA: join(bin, 'orca'),
    PGREP: join(bin, 'pgrep'),
  }
  for (const key of ['ORCH_DIR', 'GIT', 'FAKE_TASKS', 'FAKE_WORKERS', 'FAKE_REPOS', 'FAKE_ORCA_FAILS', 'FAKE_PS', 'FAKE_PGREP_FAILS']) delete env[key]
  env.HOME = join(tmp, 'home')
  const sh = (...cmd: string[]): string => {
    const done = spawnSync(cmd[0], cmd.slice(1), { env, encoding: 'utf8' })
    assert.equal(done.status, 0, `${cmd.join(' ')} 가 실패했다: ${done.stderr}`)
    return done.stdout.trim()
  }
  const repo = join(tmp, 'repo')
  sh('git', 'init', '-q', '-b', 'main', repo)
  sh('git', '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init')
  const write = (rel: string, text: string): string => {
    const target = join(repo, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
    return target
  }
  const migrate = async (args: string[], opts: { code?: number; env?: Record<string, string>; repo?: string } = {}): Promise<Done> => {
    const done = await spawnDone([process.execPath, '--disable-warning=ExperimentalWarning', SCRIPT, '--repo', opts.repo ?? repo, ...args], {
      env: { ...env, ...opts.env },
    })
    assert.equal(done.code, opts.code ?? 0, `종료 코드가 다르다\n${done.stdout}${done.stderr}`)
    return done
  }
  return { tmp, repo, env, sh, write, migrate }
}

function readJson(target: string): unknown {
  return JSON.parse(readFileSync(target, 'utf8'))
}

function writeConfig(c: Ctx, config: unknown): string {
  return c.write('.orch/config.json', `${JSON.stringify(config, null, 2)}\n`)
}

function hookPath(c: Ctx, event: string): string {
  return join(c.repo, '.orch/hooks', `${event}.ts`)
}

// 받은 인자를 log 에 JSON 한 줄로 적는 업무 완료 명령. 핸들러가 환경을 바꾸지 않아도 되게 기록 경로를 파일에 박는다
function taskCli(c: Ctx): { path: string; calls: () => string[][] } {
  const log = join(c.tmp, 'task-cli.jsonl')
  const path = writeNodeBin(c.tmp, 'task-cli', `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')\n`)
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line)
          .map((line) => JSON.parse(line) as string[])
      : []
  return { path, calls }
}

const PR = {
  number: 101,
  title: '[PROJ-123] 기능',
  branch: 'feat/x',
  head: 'a'.repeat(40),
  author: 'me',
  draft: false,
  url: 'https://github.example.com/owner/repo/pull/101',
}

async function fireIn(c: Ctx, event: string, input: Record<string, unknown>, cwd?: string) {
  const lines: string[] = []
  const result = await fire(event, input, { repo: c.repo, base: 'main', run: null, cwd, out: (line) => lines.push(line) })
  return { result, lines }
}

describe('migrate-hooks', { concurrency: 4 }, () => {
  test('미리보기는 핸들러를 쓰지 않고 설정을 바꾸지 않는다', async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: 'echo hi', after_merged: './bin/deploy.sh' } })
    const before = readFileSync(config, 'utf8')
    const { stdout } = await c.migrate([])
    assert.ok(stdout.includes('만들 핸들러 .orch/hooks/before-merge.ts <- queue.before'), stdout)
    assert.ok(stdout.includes('만들 핸들러 .orch/hooks/after-queue.ts <- queue.after_merged'), stdout)
    assert.ok(stdout.includes('설정에서 지울 키 queue.before'), stdout)
    assert.equal(readFileSync(config, 'utf8'), before)
    assert.ok(!existsSync(join(c.repo, '.orch/hooks')))
  })

  test('queue.before 를 옮긴 before-merge.ts 는 옛 명령에 PR 과 BRANCH 를 넘기고 설정에서 그 키를 지운다', async (t) => {
    const c = setup(t)
    const got = join(c.tmp, 'before.txt')
    const command = `printf '%s|%s|%s|%s|%s\\n' "$PR" "$BRANCH" "$OWNER" "$REPO" "$GH_HOST" > '${got}'`
    const config = writeConfig(c, { queue: { required: ['test'], before: command, verify_merged_when: 'code' }, finish: { run: 'run_x' } })
    const { stdout } = await c.migrate(['--apply'])
    assert.ok(stdout.includes('핸들러를 만듦 .orch/hooks/before-merge.ts <- queue.before'), stdout)
    assert.ok(readFileSync(hookPath(c, 'before-merge'), 'utf8').startsWith('// orch doctor migrate-hooks 가 `queue.before` 에서 만들었다.'))
    assert.deepEqual(readJson(config), { queue: { required: ['test'], verify_merged_when: 'code' }, finish: { run: 'run_x' } })

    const { result } = await fireIn(c, 'before-merge', { pr: PR, owner: 'owner', name: 'repo', last_of_task: false })
    assert.equal(result.result, 'pass', result.reason)
    assert.equal(readFileSync(got, 'utf8'), '101|feat/x|owner|repo|github.example.com\n')
  })

  test('옮긴 queue.before 는 PR별 명령이 있는 입력이면 기본 명령을 건너뛴다', async (t) => {
    const c = setup(t)
    const got = join(c.tmp, 'before.txt')
    writeConfig(c, { queue: { before: `printf 'default\n' >> '${got}'` } })
    await c.migrate(['--apply'])
    for (const has_pr_command of [true, false, true]) {
      const { result } = await fireIn(c, 'before-merge', { pr: PR, has_pr_command })
      assert.equal(result.result, 'pass', result.reason)
    }
    assert.equal(readFileSync(got, 'utf8'), 'default\n')
  })

  test('만든 핸들러는 연결된 워크트리를 repo 로 받으면 옛 명령을 그 워크트리에서 부른다', async (t) => {
    const c = setup(t)
    const wt = join(c.tmp, 'wt')
    c.sh('git', '-C', c.repo, 'worktree', 'add', '-q', '-b', 'wt', wt)
    const before = join(c.tmp, 'before.txt')
    const after = join(c.tmp, 'after.txt')
    const deploy = join(c.tmp, 'deploy.txt')
    // 업무 완료 명령은 셸 없이 돌아 pwd 를 쓸 수 없다. 작업 디렉터리를 적는 명령으로 본다
    const cwdCli = writeNodeBin(c.tmp, 'cwd-cli', `require('node:fs').writeFileSync(${JSON.stringify(deploy)}, process.cwd())\n`)
    writeConfig(c, {
      queue: { before: `pwd -P > '${before}'`, after_merged: `pwd -P > '${after}'` },
      finish: { task_pattern: '(PROJ-[0-9]+)', complete_cmd: `${cwdCli} {number}` },
    })
    await c.migrate(['--apply'])
    // 핸들러는 주 checkout 의 .orch/hooks 에 있다. 머지 큐와 finish-pr 이 --repo 로 받은 워크트리를 repo 로 넘기는 경우다
    const fireWt = (event: string, input: Record<string, unknown>) => fire(event, input, { repo: wt, base: 'main', run: null, out: () => {} })
    assert.equal((await fireWt('before-merge', { pr: PR, owner: 'owner', name: 'repo', last_of_task: false })).result, 'pass')
    assert.equal((await fireWt('after-queue', { merged_prs: [101], code_prs: [101], held_prs: [] })).result, 'pass')
    assert.equal((await fireWt('after-deploy', { pr: PR, merge_commit: 'c'.repeat(40), deploy: 'success', last_of_task: true })).result, 'pass')
    assert.equal(readFileSync(before, 'utf8').trim(), wt)
    assert.equal(readFileSync(after, 'utf8').trim(), wt)
    assert.equal(readFileSync(deploy, 'utf8'), wt)
  })

  test('옛 명령이 stdin 을 읽지 않고 끝나도 그 종료 코드로 끝난다', async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: 'exit 0' } })
    await c.migrate(['--apply'])
    // 입력이 파이프 버퍼보다 커서 옛 명령이 먼저 끝나면 핸들러의 쓰기가 반드시 EPIPE 를 만난다
    const pr = { ...PR, title: 'x'.repeat(1 << 20) }
    const { result } = await fireIn(c, 'before-merge', { pr, owner: 'owner', name: 'repo', last_of_task: false })
    assert.equal(result.result, 'pass', result.reason)
  })

  test('옛 명령의 종료 코드를 그대로 낸다', async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { before: 'echo 백업할 DB 가 없다; exit 10' } })
    await c.migrate(['--apply'])
    const { result, lines } = await fireIn(c, 'before-merge', { pr: PR, owner: 'owner', name: 'repo', last_of_task: false })
    assert.equal(result.result, 'reject')
    assert.ok(lines.includes('HOOK-REJECT before-merge 백업할 DB 가 없다'), lines.join('\n'))
  })

  test('verify-merged.ts 는 사본에서 사본 경로와 파일 목록을 받고, after-queue.ts 는 머지한 PR 을 받는다', async (t) => {
    const c = setup(t)
    const got = join(c.tmp, 'verify.txt')
    const queued = join(c.tmp, 'after.txt')
    writeConfig(c, {
      queue: {
        verify_merged: `{ printf '%s\\n' "$1" "$MERGE_COPY" "$PWD" "$PR_HEAD" "$BASE_HEAD" "$CHANGED_FILES" "$OVERLAP_FILES"; } > '${got}'`,
        after_merged: `printf '%s|%s\\n' "$MERGED_PRS" "$CODE_PRS" > '${queued}'`,
      },
    })
    await c.migrate(['--apply'])
    const copy = join(c.tmp, 'copy')
    mkdirSync(copy)
    const input = { pr: PR, copy, base_head: 'b'.repeat(40), changed_files: ['a.ts', 'b.ts'], overlap_files: ['a.ts'] }
    const verify = await fireIn(c, 'verify-merged', input, copy)
    assert.equal(verify.result.result, 'pass')
    assert.equal(readFileSync(got, 'utf8'), [copy, copy, copy, 'a'.repeat(40), 'b'.repeat(40), 'a.ts', 'b.ts', 'a.ts', ''].join('\n'))
    const queue = await fireIn(c, 'after-queue', { merged_prs: [101, 102], code_prs: [102], held_prs: [] })
    assert.equal(queue.result.result, 'pass')
    assert.equal(readFileSync(queued, 'utf8'), '101 102|102\n')
  })

  test('after-deploy.ts 는 마지막 PR 의 배포가 성공했을 때만 번호를 바꾼 인자로 옛 명령을 부른다', async (t) => {
    const c = setup(t)
    const cli = taskCli(c)
    const config = writeConfig(c, { finish: { run: 'run_x', task_pattern: '(?P<n>PROJ-[0-9]+)', complete_cmd: `${cli.path} complete {number} 'note {number}'` } })
    await c.migrate(['--apply'])
    // task_pattern 은 마지막 PR 판정이 읽어 남는다
    assert.deepEqual(readJson(config), { finish: { run: 'run_x', task_pattern: '(?P<n>PROJ-[0-9]+)' } })

    const done = await fireIn(c, 'after-deploy', { pr: PR, merge_commit: 'c'.repeat(40), deploy: 'success', last_of_task: true })
    assert.equal(done.result.result, 'pass')
    assert.deepEqual(cli.calls(), [['complete', 'PROJ-123', 'note PROJ-123']])

    const failed = await fireIn(c, 'after-deploy', { pr: PR, merge_commit: 'c'.repeat(40), deploy: 'failure', last_of_task: true })
    assert.equal(failed.result.result, 'pass')
    const middle = await fireIn(c, 'after-deploy', { pr: PR, merge_commit: 'c'.repeat(40), deploy: 'none', last_of_task: false })
    assert.equal(middle.result.result, 'pass')
    assert.equal(cli.calls().length, 1, '배포 실패와 중간 PR 에서는 부르지 않아야 한다')
  })

  test('after-deploy.ts 는 번호가 없거나 안전하지 않으면 부르지 않고 1 로 끝난다', async (t) => {
    const c = setup(t)
    const cli = taskCli(c)
    writeConfig(c, { finish: { task_pattern: '(PROJ-\\S+)', complete_cmd: `${cli.path} complete {number}` } })
    await c.migrate(['--apply'])
    for (const title of ['PROJ-1;rm 기능', '번호 없는 제목']) {
      const { result, lines } = await fireIn(c, 'after-deploy', { pr: { ...PR, title }, merge_commit: null, deploy: 'none', last_of_task: true })
      assert.equal(result.result, 'fail', title)
      assert.equal(result.code, 1, title)
      assert.ok(lines.includes('HOOK-FAIL after-deploy 1'), lines.join('\n'))
    }
    assert.deepEqual(cli.calls(), [])
  })

  test('JS 정규식으로 바꿀 수 없는 task_pattern 은 옮기지 않고 설정에 남긴다', async (t) => {
    const c = setup(t)
    const finish = { task_pattern: '(?i)proj-(\\d+)', complete_cmd: 'task-cli complete {number}' }
    const config = writeConfig(c, { queue: { before: 'echo hi' }, finish })
    const { stdout } = await c.migrate(['--apply'], { code: 1 })
    assert.ok(stdout.includes('옮기지 못함 finish.complete_cmd, finish.task_pattern'), stdout)
    assert.ok(stdout.includes('"(?i)proj-(\\\\d+)"'), stdout)
    assert.ok(stdout.includes('JS 정규식으로 고쳐 task_pattern 에 다시 적고 다시 돌린다'), stdout)
    assert.ok(!existsSync(hookPath(c, 'after-deploy')))
    assert.deepEqual(readJson(config), { queue: {}, finish })
    assert.ok(existsSync(hookPath(c, 'before-merge')), '옮길 수 있는 칸은 옮긴다')
  })

  test('핸들러 파일이 이미 있으면 덮지 않고 1 이다', async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: 'echo hi' } })
    const mine = c.write('.orch/hooks/before-merge.ts', '// 저장소가 쓴 핸들러\n')
    const { stdout } = await c.migrate(['--apply'], { code: 1 })
    assert.ok(stdout.includes('겹침 .orch/hooks/before-merge.ts 이 이미 있다. queue.before 를 옮기지 않았다'), stdout)
    assert.equal(readFileSync(mine, 'utf8'), '// 저장소가 쓴 핸들러\n')
    assert.deepEqual(readJson(config), { queue: { before: 'echo hi' } })
  })

  test('dispatch 와 worker 가 살아 있어도 --apply 는 적용한다', async (t) => {
    const c = setup(t)
    const spec = c.write('.orch/specs/spec-a.md', '작업 중\n')
    const config = writeConfig(c, { queue: { before: 'echo hi' } })
    await c.migrate(['--apply'], {
      env: {
        FAKE_TASKS: JSON.stringify([{ id: 't1', status: 'running', spec: `지시서 ${spec} 를 읽는다.` }]),
        FAKE_WORKERS: JSON.stringify([{ dispatchId: 'ctx_1', dispatchStatus: 'running', terminalState: 'active', resource: { ownershipState: 'owned', worktreeId: `wt::${c.repo}` } }]),
      },
    })
    assert.ok(existsSync(hookPath(c, 'before-merge')))
    assert.deepEqual(readJson(config), { queue: {} })
    assert.equal(readFileSync(spec, 'utf8'), '작업 중\n')
  })

  test('orca 를 실행할 수 없어도 --apply 는 적용한다', async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: 'echo hi' } })
    await c.migrate(['--apply'], { env: { ORCA: join(c.tmp, 'missing-orca') } })
    assert.ok(existsSync(hookPath(c, 'before-merge')))
    assert.deepEqual(readJson(config), { queue: {} })
  })

  test('pgrep 을 돌리지 못하면 --apply 를 막는다', async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: 'echo hi' } })
    const { stderr } = await c.migrate(['--apply'], { code: 3, env: { FAKE_PGREP_FAILS: '1' } })
    assert.ok(stderr.includes('pgrep 으로 머지 큐와 마무리 프로세스를 확인하지 못했다'), stderr)
    assert.ok(!existsSync(hookPath(c, 'before-merge')))
    assert.deepEqual(readJson(config), { queue: { before: 'echo hi' } })
  })

  test('머지 큐가 돌면 --apply 도 막는다', async (t) => {
    const c = setup(t)
    const config = writeConfig(c, { queue: { before: 'echo hi' } })
    const line = '11 node --disable-warning=ExperimentalWarning /skill/scripts/merge_queue.ts 101'
    const { stderr } = await c.migrate(['--apply'], { code: 3, env: { FAKE_PS: line } })
    assert.ok(stderr.includes(`막음 머지 큐나 마무리가 돌고 있다: ${line}`), stderr)
    assert.ok(!existsSync(hookPath(c, 'before-merge')))
    assert.deepEqual(readJson(config), { queue: { before: 'echo hi' } })
  })

  test('설정이나 hooks 를 git 이 추적하면 git add -f 명령을 보인다', async (t) => {
    const c = setup(t)
    writeConfig(c, { queue: { after_merged: './bin/deploy.sh' } })
    c.sh('git', '-C', c.repo, 'add', '-f', '.orch/config.json')
    c.sh('git', '-C', c.repo, 'commit', '-q', '-m', 'config')
    const { stdout } = await c.migrate(['--apply'])
    assert.ok(stdout.includes(`추적 파일 git -C ${c.repo} add -f .orch/hooks/after-queue.ts .orch/config.json`), stdout)
    assert.ok(!c.sh('git', '-C', c.repo, 'status', '--porcelain').includes('A '), '스테이징하지 않아야 한다')
  })

  test('옮길 칸이 없으면 0 이다', async (t) => {
    const c = setup(t)
    assert.equal((await c.migrate([])).stdout, '옮길 칸이 없다\n')
    writeConfig(c, { queue: { required: ['test'], verify_merged_when: 'code' } })
    assert.equal((await c.migrate(['--apply'])).stdout, '옮길 칸이 없다\n')
  })
})
