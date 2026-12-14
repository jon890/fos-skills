// content-preview 외부 승인 계약의 감싸기(scripts/lib/approval-cmd/approval)와 그 경로를 세션 환경에 적는 SessionStart 훅을 본다.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { fakeBin } from '../../../tests/fixtures/fake-bin.ts'
import type { ApprovalFile } from '../../core/approvals.ts'
import { orchArgs } from './approval-cmd.ts'
import { APPROVAL_CMD, approvalEnvLines } from '../../../hooks/approval-env.ts'

const wrapper = fileURLToPath(new URL('./approval', import.meta.url))
const hook = fileURLToPath(new URL('../../../hooks/approval-env.ts', import.meta.url))
const scripts = fileURLToPath(new URL('../..', import.meta.url))
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })

test('계약의 add, check, cancel 을 orch board approval 로 그대로 넘기고 다른 꼴은 사용법 오류다', () => {
  const env = { ORCA_TERMINAL_HANDLE: 'term_c' }
  assert.deepEqual(orchArgs(['add', 'pr-x', '--kind', 'post', '--title', '제목', '--preview', '/p.html', '--then', '등록'], env), {
    args: ['board', 'approval', 'add', 'pr-x', '--kind', 'post', '--title', '제목', '--preview', '/p.html', '--then', '등록'],
  })
  assert.deepEqual(orchArgs(['check', 'pr-x', '--version', '3'], env), { args: ['board', 'approval', 'check', 'pr-x', '--version', '3'] })
  assert.deepEqual(orchArgs(['cancel', 'pr-x', '--reason', 'chat'], {}), { args: ['board', 'approval', 'cancel', 'pr-x', '--reason', 'chat'] })
  for (const argv of [[], ['list'], ['add'], ['add', '--kind', 'post']]) assert.equal((orchArgs(argv, env) as { code: number }).code, 2, argv.join(' '))
})

test('Orca 터미널이 아닌 세션의 add 는 1 로 끝내 스킬이 채팅 확인으로 돌아가게 한다', () => {
  const result = spawnSync(wrapper, ['add', 'pr-x', '--kind', 'post', '--title', '제목', '--preview', '/p.html'], {
    encoding: 'utf8',
    env: { ...process.env, ORCA_TERMINAL_HANDLE: '' },
    timeout: 15000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /채팅으로 확인받는다/)
})

test('Run 에 묶인 코디네이터 터미널에서 감싸기 add 가 보드 승인 카드를 올리고 Run 이 없으면 1 이다', () => {
  const root = mkdtempSync(join(tmpdir(), 'approval-cmd-'))
  try {
    spawnSync('git', ['init', '-q', root])
    const preview = join(root, '.orch/previews/pr-x/preview.html')
    mkdirSync(join(root, '.orch/previews/pr-x'), { recursive: true })
    // content-preview 생성기가 head 에 넣는 표지가 있어야 post 카드로 올라간다
    writeFileSync(preview, '<html><head><meta name="generator" content="content-preview"></head><body><p>본문</p></body></html>')
    const workers = envelope({ workers: [], scope: { source: 'all' }, page: {} })
    const orca = fakeBin(root, 'orca', [{ args: ['run-current'], stdout: envelope({ run: { id: 'R1' } }) }, { stdout: workers }])
    const env = { ...process.env, ORCH_DIR: join(root, '.orch'), ORCA: orca.path, ORCA_TERMINAL_HANDLE: 'term_c', ORCH_SCRIPTS_DIR: resolve(scripts) }
    const call = (args: string[]) => spawnSync(wrapper, args, { cwd: root, env, encoding: 'utf8', timeout: 30000 })
    const added = call(['add', 'pr-x', '--kind', 'post', '--title', 'PR 본문 확인', '--preview', preview, '--then', 'PR 을 연다'])
    assert.equal(added.status, 0, added.stderr)
    assert.match(added.stdout, /^APPROVAL-ADD pr-x post 1$/m)
    const saved = JSON.parse(readFileSync(join(root, '.orch/state/approvals.json'), 'utf8')) as ApprovalFile
    assert.equal(saved.entries.at(-1)?.run, 'R1')
    assert.equal(saved.entries.at(-1)?.then, 'PR 을 연다')
    const cancelled = call(['cancel', 'pr-x', '--reason', 'chat'])
    assert.equal(cancelled.status, 0, cancelled.stderr)
    assert.match(cancelled.stdout, /^APPROVAL-CANCEL pr-x$/m)
    orca.setRules([{ args: ['run-current'], stdout: envelope({ run: null }) }, { stdout: workers }])
    assert.equal(call(['add', 'pr-y', '--kind', 'post', '--title', '제목', '--preview', preview]).status, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SessionStart 훅은 승인 도구 변수가 비었거나 orch 감싸기일 때만 지금 감싸기로 정하고 사용자 도구는 그대로 둔다', () => {
  const root = mkdtempSync(join(tmpdir(), 'approval-env-'))
  try {
    const envFile = join(root, 'env.sh')
    const ran = spawnSync(process.execPath, [hook], { input: '{}', encoding: 'utf8', env: { ...process.env, CLAUDE_ENV_FILE: envFile } })
    assert.equal(ran.status, 0)
    assert.equal(readFileSync(envFile, 'utf8'), approvalEnvLines())
    const after = (before: string) => spawnSync('sh', ['-c', `. '${envFile}'; printf %s "$AI_SDT_APPROVAL_CMD"`], { encoding: 'utf8', env: { ...process.env, AI_SDT_APPROVAL_CMD: before } }).stdout
    assert.equal(after(''), APPROVAL_CMD)
    assert.equal(after('/old/plugins/cache/fos-skills/0.1.0/skills/orch/scripts/lib/approval-cmd/approval'), APPROVAL_CMD)
    assert.equal(after('/Users/me/bin/approval'), '/Users/me/bin/approval')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('플러그인을 다시 읽은 뒤 옛 감싸기를 호출하면 현재 번들의 승인 명령이 인자와 종료 코드를 이어받는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'approval-reload-'))
  try {
    const plugins = join(root, 'plugins')
    const old = join(plugins, 'cache/fos-skills/fos-skills/old')
    const current = join(plugins, 'cache/fos-skills/fos-skills/current')
    const approvalDir = 'skills/orch/scripts/lib/approval-cmd'
    mkdirSync(join(old, approvalDir), { recursive: true })
    mkdirSync(join(current, approvalDir), { recursive: true })
    copyFileSync(wrapper, join(old, approvalDir, 'approval'))
    copyFileSync(join(scripts, 'lib/approval-cmd/approval-cmd.ts'), join(old, approvalDir, 'approval-cmd.ts'))
    mkdirSync(join(old, 'skills/orch/scripts/core'))
    for (const file of ['lib/install-record.ts', 'lib/py.ts', 'core/regexp.ts']) {
      copyFileSync(join(scripts, file), join(old, 'skills/orch/scripts', file))
    }
    mkdirSync(join(old, 'skills/orch/bin'))
    writeFileSync(join(old, 'skills/orch/bin/orch.ts'), 'process.exitCode = 8')
    writeFileSync(
      join(current, approvalDir, 'approval-cmd.ts'),
      `
      export function main(args) {
        console.log(JSON.stringify(args))
        return 7
      }
    `,
    )
    writeFileSync(
      join(plugins, 'installed_plugins.json'),
      JSON.stringify({
        plugins: { 'fos-skills@fos-skills': [{ scope: 'user', installPath: current }] },
      }),
    )
    const args = ['check', '카드 이름', '--version', '3']
    const result = spawnSync(process.execPath, [join(old, approvalDir, 'approval'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: root },
      timeout: 15000,
    })
    assert.equal(result.status, 7, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), args)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
