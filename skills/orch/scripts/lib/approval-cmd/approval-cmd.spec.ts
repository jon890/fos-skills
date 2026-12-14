// content-preview 외부 승인 계약의 감싸기(scripts/lib/approval-cmd/approval)와 그 경로를 세션 환경에 적는 SessionStart 훅을 본다.
// 프로세스를 띄우지 않는다. 감싸기의 main 은 tests/helpers/in-process.ts 의 inProcess 로 부르고, orch 는 진입점(bin/orch.ts)의 main 을
// 같은 프로세스에서 부른다(entry-start.ts 의 startScript). orca 는 아래 규칙 가짜가, 저장소 위치를 묻는 git 은 repoGit 이 답한다.
// 실행 파일 `approval` 은 확장자가 없어 그대로는 모듈로 읽지 못한다. 같은 글을 .mjs 로 옮겨 이 프로세스에서 읽는다.
// 세션 환경 파일의 case 줄은 sh 가 그 뜻대로 읽는다고 보고, 줄의 꼴과 그 꼴이 고르는 값을 본다.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { matchRule, type FakeRule } from '../../../../../modules/testkit/fake-bin.ts'
import { main as orch } from '../../../bin/orch.ts'
import { freshReference, startScript } from '../../../tests/helpers/entry-start.ts'
import { inProcess } from '../../../tests/helpers/in-process.ts'
import { repoGit } from '../../../tests/helpers/repo-git.ts'
import type { ApprovalFile } from '../../core/approvals.ts'
import type { RunOptions, RunResult, Runner } from '../proc.ts'
import { main as approval, orchArgs } from './approval-cmd.ts'
import { APPROVAL_CMD, APPROVAL_CMD_SUFFIX, approvalEnvLines, writeApprovalEnv } from '../../../hooks/approval-env.ts'

const wrapper = fileURLToPath(new URL('./approval', import.meta.url))
const scripts = fileURLToPath(new URL('../..', import.meta.url))
const envelope = (result: unknown) => JSON.stringify({ ok: true, result })
const ORCA = 'orca-fake'

test('계약의 add, check, cancel 을 orch board approval 로 그대로 넘기고 다른 꼴은 사용법 오류다', () => {
  const env = { ORCA_TERMINAL_HANDLE: 'term_c' }
  assert.deepEqual(orchArgs(['add', 'pr-x', '--kind', 'post', '--title', '제목', '--preview', '/p.html', '--then', '등록'], env), {
    args: ['board', 'approval', 'add', 'pr-x', '--kind', 'post', '--title', '제목', '--preview', '/p.html', '--then', '등록'],
  })
  assert.deepEqual(orchArgs(['check', 'pr-x', '--version', '3'], env), { args: ['board', 'approval', 'check', 'pr-x', '--version', '3'] })
  assert.deepEqual(orchArgs(['cancel', 'pr-x', '--reason', 'chat'], {}), { args: ['board', 'approval', 'cancel', 'pr-x', '--reason', 'chat'] })
  for (const argv of [[], ['list'], ['add'], ['add', '--kind', 'post']]) assert.equal((orchArgs(argv, env) as { code: number }).code, 2, argv.join(' '))
})

test('Orca 터미널이 아닌 세션의 add 는 1 로 끝내 스킬이 채팅 확인으로 돌아가게 한다', async () => {
  const result = await inProcess(() => approval(['add', 'pr-x', '--kind', 'post', '--title', '제목', '--preview', '/p.html']), { env: { ORCA_TERMINAL_HANDLE: '' } })
  assert.equal(result.code, 1)
  assert.match(result.stderr, /채팅으로 확인받는다/)
  assert.deepEqual(result.spawned, [])
})

test('Run 에 묶인 코디네이터 터미널에서 감싸기 add 가 보드 승인 카드를 올리고 Run 이 없으면 1 이다', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'approval-cmd-')))
  try {
    // git init 대신 .git 폴더 하나로 저장소를 만든다. 진입점이 설정 참고 파일 생성기를 띄우지 않게 지금 참고 파일을 둔다
    mkdirSync(join(root, '.git'))
    freshReference(join(root, '.orch'))
    const preview = join(root, '.orch/previews/pr-x/preview.html')
    mkdirSync(join(root, '.orch/previews/pr-x'), { recursive: true })
    // content-preview 생성기가 head 에 넣는 표지가 있어야 post 카드로 올라간다
    writeFileSync(preview, '<html><head><meta name="generator" content="content-preview"></head><body><p>본문</p></body></html>')
    const workers = envelope({ workers: [], scope: { source: 'all' }, page: {} })
    let rules: FakeRule[] = [{ args: ['run-current'], stdout: envelope({ run: { id: 'R1' } }) }, { stdout: workers }]
    const runner = (argv: string[], opts: RunOptions, refuse: Runner): RunResult => {
      if (argv[0] !== ORCA) return repoGit(refuse)(argv, opts)
      const rule = matchRule(rules, argv.slice(1))
      return { code: rule?.code ?? 0, stdout: rule?.stdout ?? '', stderr: rule?.stderr ?? '', timedOut: false }
    }
    const env = { ORCH_DIR: join(root, '.orch'), ORCA, ORCA_TERMINAL_HANDLE: 'term_c', ORCH_SCRIPTS_DIR: scripts }
    // 감싸기가 넘긴 인자로 진입점의 main 을 부른다. 진입점은 고른 스크립트의 main 을 이 프로세스에서 부른다
    const call = async (args: string[]) => {
      const done = await inProcess(() => approval(args, process.env, (orchArgv) => orch(orchArgv, startScript)), { cwd: root, env, runner })
      assert.deepEqual(done.spawned, [], '가짜가 모르는 명령')
      return done
    }
    const added = await call(['add', 'pr-x', '--kind', 'post', '--title', 'PR 본문 확인', '--preview', preview, '--then', 'PR 을 연다'])
    assert.equal(added.code, 0, added.stderr)
    assert.match(added.stdout, /^APPROVAL-ADD pr-x post 1$/m)
    const saved = JSON.parse(readFileSync(join(root, '.orch/state/approvals.json'), 'utf8')) as ApprovalFile
    assert.equal(saved.entries.at(-1)?.run, 'R1')
    assert.equal(saved.entries.at(-1)?.then, 'PR 을 연다')
    const cancelled = await call(['cancel', 'pr-x', '--reason', 'chat'])
    assert.equal(cancelled.code, 0, cancelled.stderr)
    assert.match(cancelled.stdout, /^APPROVAL-CANCEL pr-x$/m)
    rules = [{ args: ['run-current'], stdout: envelope({ run: null }) }, { stdout: workers }]
    assert.equal((await call(['add', 'pr-y', '--kind', 'post', '--title', '제목', '--preview', preview])).code, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// 세션 환경 파일의 case 줄을 sh 처럼 읽어, 지금 값이 before 일 때 줄을 읽은 뒤의 AI_SDT_APPROVAL_CMD 를 낸다.
// 줄의 꼴은 `case "${AI_SDT_APPROVAL_CMD:-}" in <패턴>|<패턴>) export AI_SDT_APPROVAL_CMD='<값>' ;; esac` 하나다.
// 패턴의 `*` 는 아무 글자열, `''` 는 빈 값이다. 꼴이 바뀌면 이 읽기가 실패해 테스트가 알린다
function sourced(line: string, before: string): string {
  const shape = /^case "\$\{AI_SDT_APPROVAL_CMD:-\}" in (.+?)\) export AI_SDT_APPROVAL_CMD='((?:[^']|'\\'')*)' ;; esac\n$/.exec(line)
  assert.ok(shape, `모르는 꼴: ${line}`)
  const value = shape[2].replaceAll("'\\''", "'")
  const patterns = shape[1].split('|').map((p) => (p === "''" ? '' : p))
  const matches = patterns.some((p) =>
    new RegExp(
      `^${p
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*')}$`,
    ).test(before),
  )
  return matches ? value : before
}

test('SessionStart 훅은 승인 도구 변수가 비었거나 orch 감싸기일 때만 지금 감싸기로 정하고 사용자 도구는 그대로 둔다', () => {
  const root = mkdtempSync(join(tmpdir(), 'approval-env-'))
  try {
    const envFile = join(root, 'env.sh')
    writeApprovalEnv(envFile)
    assert.equal(readFileSync(envFile, 'utf8'), approvalEnvLines())
    // 환경 파일이 없거나 적지 못해도 세션 시작을 막지 않는다
    writeApprovalEnv(undefined)
    writeApprovalEnv(join(root, 'missing', 'env.sh'))
    const line = readFileSync(envFile, 'utf8')
    assert.ok(line.includes(APPROVAL_CMD_SUFFIX))
    assert.equal(sourced(line, ''), APPROVAL_CMD)
    assert.equal(sourced(line, '/old/plugins/cache/fos-skills/0.1.0/skills/orch/scripts/lib/approval-cmd/approval'), APPROVAL_CMD)
    assert.equal(sourced(line, '/Users/me/bin/approval'), '/Users/me/bin/approval')
    // 경로의 작은따옴표는 sh 의 '\'' 꼴로 감싼다
    assert.equal(sourced(approvalEnvLines("/tmp/it's/approval"), ''), "/tmp/it's/approval")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('플러그인을 다시 읽은 뒤 옛 감싸기를 호출하면 현재 번들의 승인 명령이 인자와 종료 코드를 이어받는다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'approval-reload-'))
  try {
    const plugins = join(root, 'plugins')
    const old = join(plugins, 'cache/fos-skills/fos-skills/old')
    const current = join(plugins, 'cache/fos-skills/fos-skills/current')
    const approvalDir = 'skills/orch/scripts/lib/approval-cmd'
    mkdirSync(join(old, approvalDir), { recursive: true })
    mkdirSync(join(current, approvalDir), { recursive: true })
    // 확장자 없는 실행 파일은 모듈로 읽지 못해 같은 글을 .mjs 로 둔다. 감싸기는 자기 위치(process.argv[1])로 번들을 찾는다
    const oldWrapper = join(old, approvalDir, 'approval.mjs')
    copyFileSync(wrapper, oldWrapper)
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
    const result = await inProcess(
      async () => {
        const argv = process.argv
        process.argv = [argv[0], oldWrapper, ...args]
        try {
          await import(pathToFileURL(oldWrapper).href)
          // 감싸기는 현재 번들의 main 을 기다린 뒤 process.exitCode 를 정한다. 그때까지 이벤트 루프를 몇 번 돌린다
          for (let turn = 0; turn < 1000 && process.exitCode === undefined; turn++) await new Promise((resolve) => setImmediate(resolve))
        } finally {
          process.argv = argv
        }
        return Number(process.exitCode ?? -1)
      },
      { env: { CLAUDE_CONFIG_DIR: root } },
    )
    assert.equal(result.code, 7, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), args)
    assert.deepEqual(result.spawned, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
