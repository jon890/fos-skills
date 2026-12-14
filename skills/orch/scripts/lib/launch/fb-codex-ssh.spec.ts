import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { linkBin } from '../../../../../modules/testkit/fake-bin.ts'
import { GIT_ISOLATION } from '../../../../../modules/testkit/git.ts'
import { configureShellSshAgent } from './ssh-agent.ts'
import { workerPathWithOrch } from '../../../tests/fixtures/worker-orch.ts'
import { launchInProcess } from '../../../tests/helpers/launch-worker-inproc.ts'

const key = 'orch.sshAgentSocket'
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
Object.assign(process.env, GIT_ISOLATION)

function setupWorktree(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fb-codex-ssh-')))
  const repo = join(root, 'main')
  const worktree = join(root, 'worker')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(git(root, 'init', '-q', '-b', 'main', repo).status, 0)
  assert.equal(git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init').status, 0)
  assert.equal(git(repo, 'worktree', 'add', '-q', '-b', 'worker', worktree).status, 0)
  return { root, repo, worktree }
}

test('Codex 셸에서 빠진 소켓을 일반 ssh 에 전달한다', (t) => {
  const { root, repo, worktree } = setupWorktree(t)
  assert.equal(git(repo, 'config', '--local', 'core.sshCommand', 'ssh -i /my/key').status, 0)

  const socket = '/tmp/agent with space and "quote".sock'
  const setup = configureShellSshAgent(worktree, socket)
  assert.equal(setup.status, 'set')
  assert.equal(git(worktree, 'config', '--get', 'core.sshCommand').stdout.trim(), 'ssh -i /my/key')
  assert.equal(git(repo, 'config', '--get', key).status, 1)
  writeFileSync(join(root, 'ssh'), '#!/bin/sh\nprintf "%s\\n" "$SSH_AUTH_SOCK" "$@"\n', { mode: 0o755 })

  function ssh(sock?: string): string[] {
    const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}`, SSH_AUTH_SOCK: sock }
    const result = spawnSync('sh', ['-c', `${setup.command} ssh -o BatchMode=yes example.invalid true`], { cwd: worktree, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.split('\n').slice(0, -1)
  }

  assert.deepEqual(ssh(), [socket, '-o', 'BatchMode=yes', 'example.invalid', 'true'])
  assert.equal(ssh('/tmp/worker.sock')[0], '/tmp/worker.sock')
  assert.equal(configureShellSshAgent(worktree, '/tmp/updated.sock').status, 'set')
  assert.equal(ssh()[0], '/tmp/updated.sock')
  assert.equal(configureShellSshAgent(worktree, undefined).status, 'skipped')
  assert.equal(git(worktree, 'config', '--worktree', '--get', key).status, 1)
  assert.equal(configureShellSshAgent(root, socket).status, 'skipped')
})

for (const { agent, socket, environment, applies } of [
  { agent: 'codex', socket: '/tmp/agent.sock', environment: undefined, applies: true },
  { agent: 'codex', socket: undefined, environment: undefined, applies: false },
  { agent: 'claude', socket: '/tmp/agent.sock', environment: undefined, applies: false },
  { agent: 'codex', socket: '/tmp/agent.sock', environment: 'remote-test', applies: false },
])
  test(`${environment ? '원격' : '로컬'} ${agent} 소켓 ${socket ? '있음' : '없음'} 으로 띄울 때의 ssh 안내`, async (t) => {
    const { root, repo, worktree } = setupWorktree(t)
    const spec = join(root, 'spec.md')
    const log = join(root, 'start.json')
    writeFileSync(spec, `# 테스트\n\n허락: 읽기 전용 작업이다.\nworker 선택: \`${agent}\` \`m\` effort \`기본\`. 행: impl-planned. 이유: 테스트. 후보 밖: 가짜 모델.\n`)
    linkBin(
      root,
      'orca',
      `
const [group, action, ...args] = process.argv.slice(2)
const result = {}
if (group === 'terminal' && action === 'list') result.terminals = []
if (group === 'worktree' && action === 'list') result.worktrees = [{ path: process.env.TEST_WORKTREE }]
if (group === 'orchestration' && action === 'run-list') result.runs = []
if (group === 'orchestration' && action === 'worker-start') {
  require('node:fs').writeFileSync(process.env.TEST_START_LOG, JSON.stringify(args))
  result.dispatch = { id: 'ctx_test', taskId: 'task_test' }
}
console.log(JSON.stringify({ ok: true, result }))
`,
    )
    // launch-worker 는 이 프로세스에서 부른다. 지시서 검사는 이 테스트의 관심 밖이라 발견 없음으로 둔다
    const launch = await launchInProcess(['--spec', spec, '--worktree', worktree, '--watch', '0', '--', '--agent', agent, '--model', 'm'], {
      cwd: repo,
      lint: () => [],
      timeoutMs: 30_000,
      env: {
        ...process.env,
        HOME: root,
        ORCA: join(root, 'orca'),
        ORCA_ENVIRONMENT: environment,
        ORCA_PAIRING_CODE: undefined,
        ORCH_DIR: undefined,
        CODEX_BIN: join(root, 'no-codex'),
        ORCH_MACHINE_DIR: join(root, 'machine'),
        ORCH_MACHINE_CONFIG: join(root, 'machine.json'),
        ORCH_CAPACITY_FORCE: 'open',
        ORCH_WORKER_CODEX_HOME: '',
        ORCA_CLAUDE_PROFILES: join(root, 'no-profiles'),
        ORCH_WORKER_PATH: workerPathWithOrch(root),
        SSH_AUTH_SOCK: socket,
        TEST_WORKTREE: worktree,
        TEST_START_LOG: log,
      },
    })
    assert.equal(launch.code, 0, launch.stdout + launch.stderr)
    const args: string[] = JSON.parse(readFileSync(log, 'utf8'))
    const firstInstruction = args[args.indexOf('--spec') + 1]
    assert.equal(firstInstruction.includes(key), applies)
    if (socket) assert.ok(!firstInstruction.includes(socket))
    assert.equal(launch.stdout.includes('SSH-AGENT-SHELL '), applies)
    assert.equal(git(worktree, 'config', '--worktree', '--get', key).stdout.trim(), applies ? socket : '')
  })
