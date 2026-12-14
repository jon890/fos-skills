// merge_queue.ts 의 겹침 판정과 합친 사본 검사를 진짜 git 저장소(bare origin 과 clone)로 본다. gh 만 가짜다
// (tests/fixtures/merge-queue-fakes.ts). 판정 명령은 기본 경로의 진짜 overlap_units.ts 다.
// 임시 폴더는 macOS 에서 /var 링크 아래라 사본 경로의 실경로 처리를 그대로 겪는다.

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { copyRepo, git as templateGit, GIT_ISOLATION, templateRepo } from '../../../../modules/testkit/git.ts'
import type { Repo } from '../../../../modules/testkit/git.ts'
import { FAKE_GH, HAS_TOOLS, spawnDone, writeNodeBin } from '../../tests/fixtures/merge-queue-fakes.ts'
import type { Done } from '../../tests/fixtures/merge-queue-fakes.ts'

const SCRIPT = fileURLToPath(new URL('./merge_queue.ts', import.meta.url))
const FUNCTION_RUNNER = fileURLToPath(new URL('../../tests/fixtures/merge-queue-run.ts', import.meta.url))
const SUCCESS = { status: 'COMPLETED', conclusion: 'SUCCESS' }
const CI = { name: 'CI', ...SUCCESS }
const FIVE = '1\n2\n3\n4\n5\n'

type Json = Record<string, unknown>
type Ctx = {
  tmp: string
  repo: string
  stateFile: string
  env: NodeJS.ProcessEnv
  git: (args: string[], cwd?: string) => string
  log: () => string
  merged: () => boolean
  worktreeCount: () => number
  state: () => Json
  writeState: (state: Json) => void
  branches: (feat: Record<string, string>, main: Record<string, string>, featDeletes?: string[]) => void
  runQueue: (args: string[]) => Promise<Done>
}

let bindir = ''
let template: Repo
before(() => {
  bindir = mkdtempSync(join(tmpdir(), 'merge-queue-overlap-bin-'))
  writeNodeBin(bindir, 'gh', FAKE_GH)
  // testkit 의 빈 초기 커밋 위에 이 묶음의 공통 파일을 한 번만 만든다.
  template = templateRepo()
  writeFileSync(join(template.dir, 'a.txt'), FIVE)
  writeFileSync(join(template.dir, 'b.txt'), 'b\n')
  templateGit(template.dir, ['add', '-A'])
  templateGit(template.dir, ['commit', '-q', '-m', 'merge queue fixture'])
  templateGit(template.dir, ['push', '-q', 'origin', 'main'])
})
after(() => rmSync(bindir, { recursive: true, force: true }))

function setup(t: TestContext): Ctx {
  const tmp = mkdtempSync(join(tmpdir(), 'merge-queue-overlap-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const gitconfig = join(tmp, 'gitconfig')
  // testkit 전역 설정(GIT_CONFIG_FILE)과 같은 자동 정리 설정을 둔다. 이 테스트는 자기 전역 설정 파일을 쓴다
  writeFileSync(gitconfig, '[maintenance]\n\tautoDetach = false\n')
  const stateFile = join(tmp, 'state.json')
  const logFile = join(tmp, 'log.txt')
  writeFileSync(join(tmp, 'sweep.py'), '')
  // CI 에는 git 작성자 설정이 없고, 로컬의 전역 설정은 결과를 바꿀 수 있어 고정한다
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bindir}:${process.env.PATH}`,
    FAKE_STATE: stateFile,
    FAKE_LOG: logFile,
    TMPDIR: tmp,
    MERGE_QUEUE_FAKE_GIT: '0',
    ...GIT_ISOLATION,
    GIT_CONFIG_GLOBAL: gitconfig,
    MERGE_QUEUE_SLEEP_SCALE: '0',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@x',
    CLEANUP_SWEEP: join(tmp, 'sweep.py'),
  }
  delete env.GH
  // 핸들러는 clone 의 .orch/hooks 에 둔다. 바깥 환경의 ORCH_DIR 이 그 위치를 바꾸지 않게 한다
  delete env.ORCH_DIR
  delete env.OVERLAP_UNITS
  const repo = join(tmp, 'repo')
  const git = (args: string[], cwd = repo): string => {
    const done = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
    assert.equal(done.status, 0, `git ${args.join(' ')}: ${done.stderr}`)
    return done.stdout.trim()
  }
  const write = (files: Record<string, string>, message: string) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true })
      writeFileSync(join(repo, name), text)
    }
    git(['add', '-A'])
    git(['commit', '-q', '-m', message])
  }
  const logText = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '')
  const writeState = (state: Json) => writeFileSync(stateFile, JSON.stringify(state))
  copyRepo(repo, template)
  git(['checkout', '-q', '-b', 'feat'])
  return {
    tmp,
    repo,
    stateFile,
    env,
    git,
    log: logText,
    merged: () => logText().includes('pulls.merge 1 '),
    worktreeCount: () =>
      git(['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree ')).length,
    state: () => JSON.parse(readFileSync(stateFile, 'utf8')) as Json,
    writeState,
    // feat 와 main 에 각각 커밋을 올리고 PR 상태를 쓴다. featDeletes 는 feat 가 지우는 파일이다
    branches: (feat, main, featDeletes = []) => {
      for (const name of featDeletes) unlinkSync(join(repo, name))
      write(feat, 'feat')
      git(['push', '-q', 'origin', 'feat'])
      const head = git(['rev-parse', 'HEAD'])
      git(['checkout', '-q', 'main'])
      write(main, 'main')
      git(['push', '-q', 'origin', 'main'])
      const pr = {
        state: 'OPEN',
        statusCheckRollup: [SUCCESS],
        mergeable: 'MERGEABLE',
        url: 'https://git.example.com/owner/repo/pull/1',
        headRefName: 'feat',
        baseRefName: 'main',
        headRefOid: head,
        isCrossRepository: false,
      }
      writeState({ '1': pr })
    },
    runQueue: (args) =>
      spawnDone([process.execPath, FUNCTION_RUNNER, '--repo', repo, '--threads-cmd', 'echo 0', '--no-sweep', ...args, '1'], {
        env,
      }),
  }
}

function both(r: Done): string {
  return `종료 코드 ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`
}

function has(text: string, part: string, detail = text): void {
  assert.ok(text.includes(part), `${JSON.stringify(part)} 가 없다:\n${detail}`)
}

function lacks(text: string, part: string, detail = text): void {
  assert.ok(!text.includes(part), `${JSON.stringify(part)} 가 있으면 안 된다:\n${detail}`)
}

function count(text: string, part: string): number {
  return text.split(part).length - 1
}

function hook(c: Ctx, event: string, body: string): void {
  const dir = join(c.repo, '.orch', 'hooks')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${event}.ts`), body)
}

function recordInput(file: string, code = 0): string {
  return [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    `writeFileSync(${JSON.stringify(file)}, readFileSync(0, 'utf8'))`,
    `process.exit(${code})`,
  ].join('\n')
}

function patchPr(c: Ctx, fields: Json, behind?: number): void {
  const state = c.state()
  Object.assign(state['1'] as Json, fields)
  if (behind !== undefined) state._behind = behind
  c.writeState(state)
}

describe('merge_queue 겹침', { skip: !HAS_TOOLS && 'jq 와 bash 가 필요하다', concurrency: 4 }, () => {
  test('--stop-on-overlap 은 겹친 파일만 찍고 멈춘다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n`, 'c.txt': 'c\n' }, { 'a.txt': `main\n${FIVE}` })
    const r = await c.runQueue(['--stop-on-overlap'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'STOP 1 겹침: a.txt')
    lacks(r.stdout, 'c.txt')
    assert.equal(c.merged(), false)
  })

  test('PR 이 지운 파일을 base 도 고쳤으면 겹침이다', async (t) => {
    const c = setup(t)
    c.branches({}, { 'b.txt': 'main\n' }, ['b.txt'])
    const r = await c.runQueue(['--stop-on-overlap'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'STOP 1 겹침: b.txt')
    assert.equal(c.merged(), false)
  })

  test('verify-merged 핸들러 입력에 지운 파일도 든다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'a.txt': `main\n${FIVE}` }, ['b.txt'])
    const seen = join(c.tmp, 'environment.json')
    hook(c, 'verify-merged', recordInput(seen))
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, 'utf8')) as Json
    assert.deepEqual(input.changed_files, ['a.txt', 'b.txt'])
    assert.deepEqual(input.overlap_files, ['a.txt'])
  })

  test('STOP 줄은 겹친 파일을 공백 하나로 잇고 끝 공백이 없다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n`, 'b.txt': 'feat\n' }, { 'a.txt': `main\n${FIVE}`, 'b.txt': 'main\n' })
    const r = await c.runQueue(['--stop-on-overlap'])
    has(`\n${r.stdout}`, '\nSTOP 1 겹침: a.txt b.txt\n')
  })

  test('verify-merged 핸들러가 있으면 겹침 기록 줄은 끝 공백이 없다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n`, 'b.txt': 'feat\n' }, { 'a.txt': `main\n${FIVE}`, 'b.txt': 'main\n' })
    hook(c, 'verify-merged', 'process.exit(0)\n')
    const r = await c.runQueue([])
    assert.match(r.stdout, /^\d\d:\d\d 1 겹침: a\.txt b\.txt$/m)
  })

  test('겹치지 않으면 머지한다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'b.txt': 'b2\n' })
    const r = await c.runQueue(['--stop-on-overlap'])
    assert.equal(r.code, 0, both(r))
    lacks(r.stdout, '겹침')
    assert.equal(c.merged(), true)
  })

  test('겹치지 않으면 verify-merged 핸들러를 돌리지 않는다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'b.txt': 'b2\n' })
    hook(c, 'verify-merged', 'process.exit(1)\n')
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
  })

  test('base 와 충돌하면 멈추고 사본을 남기지 않는다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': '1\n2\nfeat\n4\n5\n' }, { 'a.txt': '1\n2\nmain\n4\n5\n' })
    hook(c, 'verify-merged', 'process.exit(0)\n')
    const r = await c.runQueue([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'STOP 1 base(main) 와 합치면 충돌한다')
    assert.equal(c.merged(), false)
    assert.equal(c.worktreeCount(), 1)
  })
})
describe('merge_queue 합친 사본 검사', { skip: !HAS_TOOLS && 'jq 와 bash 가 필요하다', concurrency: 4 }, () => {
  test('합친 사본의 실경로에서 검사하고 TMPDIR 도 실경로로 준다. 끝나면 사본을 지운다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'a.txt': `main\n${FIVE}` })
    const seen = join(c.tmp, 'seen.txt')
    hook(c, 'verify-merged', [
      "import { readFileSync, writeFileSync } from 'node:fs'",
      "const text = readFileSync('a.txt', 'utf8')",
      "if (!text.includes('main') || !text.includes('feat')) process.exit(1)",
      `writeFileSync(${JSON.stringify(seen)}, process.cwd())`,
    ].join('\n'))
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, '1 겹침: a.txt')
    has(r.stdout, '합친 사본의 검사 통과')
    assert.equal(c.merged(), true)
    const copy = readFileSync(seen, 'utf8').trim()
    const real = realpathSync(c.tmp)
    assert.equal(dirname(copy), real)
    assert.match(copy, /\/merge-queue-pr1-\d+$/)
    assert.equal(existsSync(copy), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test('hooks/verify-merged.ts 만 있어도 겹친 PR 의 사본에서 그 핸들러가 돈다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'a.txt': `main\n${FIVE}` })
    const seen = join(c.tmp, 'verify.json')
    mkdirSync(join(c.repo, '.orch', 'hooks'), { recursive: true })
    writeFileSync(
      join(c.repo, '.orch', 'hooks', 'verify-merged.ts'),
      [
        "import { readFileSync, writeFileSync } from 'node:fs'",
        `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ input: JSON.parse(readFileSync(0, 'utf8')), cwd: process.cwd() }))`,
      ].join('\n'),
    )
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, '1 겹침: a.txt')
    has(r.stdout, '합친 사본의 검사 통과')
    assert.equal(c.merged(), true)
    const { input, cwd } = JSON.parse(readFileSync(seen, 'utf8')) as { input: Json; cwd: string }
    assert.equal(cwd, input.copy)
    assert.match(String(input.copy), /\/merge-queue-pr1-\d+$/)
    assert.deepEqual(input.overlap_files, ['a.txt'])
    assert.equal(input.base_head, c.git(['rev-parse', 'main']))
    assert.equal(existsSync(String(input.copy)), false)
  })

  test('hooks/verify-merged.ts 만 있어도 --verify-merged-when code 를 받고, 그 실패는 검사 실패다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'b.txt': 'b2\n' })
    mkdirSync(join(c.repo, '.orch', 'hooks'), { recursive: true })
    writeFileSync(join(c.repo, '.orch', 'hooks', 'verify-merged.ts'), 'process.exit(4)\n')
    const r = await c.runQueue(['--verify-merged-when', 'code'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'HOOK-FAIL verify-merged 4')
    has(r.stdout, 'STOP 1 합친 사본의 검사 실패(종료 코드 4)')
    assert.equal(c.merged(), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test('검사가 실패하면 멈추고 사본을 지운다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'a.txt': `main\n${FIVE}` })
    const seen = join(c.tmp, 'seen.txt')
    hook(c, 'verify-merged', recordInput(seen, 3))
    const r = await c.runQueue([])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'STOP 1 합친 사본의 검사 실패(종료 코드 3)')
    assert.equal(c.merged(), false)
    assert.equal(existsSync(String((JSON.parse(readFileSync(seen, 'utf8')) as Json).copy)), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test('verify-merged 핸들러는 PR, 바뀐 파일, 겹친 파일, 두 커밋 id, 사본 경로를 stdin으로 받는다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n`, 'tests/new file.test.ts': 'test\n' }, { 'a.txt': `main\n${FIVE}` })
    const seen = join(c.tmp, 'environment.json')
    hook(c, 'verify-merged', recordInput(seen))
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, 'utf8')) as Json
    assert.equal((input.pr as Json).number, 1)
    assert.deepEqual(input.changed_files, ['a.txt', 'tests/new file.test.ts'])
    assert.deepEqual(input.overlap_files, ['a.txt'])
    assert.equal(input.base_head, c.git(['rev-parse', 'main']))
    assert.equal(existsSync(String(input.copy)), false)
  })

  test('code 는 겹치지 않은 코드 PR 도 검사한다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'b.txt': 'b2\n' })
    hook(c, 'verify-merged', 'process.exit(4)\n')
    const r = await c.runQueue(['--verify-merged-when', 'code'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, '합친 사본의 검사 실패(종료 코드 4)')
    lacks(r.stdout, '겹침')
    assert.equal(c.merged(), false)
    assert.equal(c.worktreeCount(), 1)
  })

  test('문서만 바꾼 PR 은 겹쳐도 검사 없이 머지한다', async (t) => {
    const c = setup(t)
    c.branches({ 'docs/a.md': 'feat\n' }, { 'docs/a.md': 'main\n' })
    hook(c, 'verify-merged', 'process.exit(1)\n')
    const r = await c.runQueue(['--docs-glob', 'docs/*,*.txt'])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, '1 겹침: docs/a.md')
    has(r.stdout, '문서만 바꿨다')
    assert.equal(c.merged(), true)
  })

  test('--docs-glob 은 바뀐 파일을 모두 덮어야 문서 PR 이다', async (t) => {
    const c = setup(t)
    c.branches({ 'docs/a.md': 'feat\n', 'c.py': 'c\n' }, { 'b.txt': 'b2\n' })
    hook(c, 'verify-merged', 'process.exit(5)\n')
    const r = await c.runQueue(['--verify-merged-when', 'code', '--docs-glob', 'docs/*'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, '검사 실패(종료 코드 5)')
  })

  test('code 에서도 겹치지 않은 문서 PR 은 검사 없이 머지한다', async (t) => {
    const c = setup(t)
    c.branches({ 'README.md': 'x\n' }, { 'b.txt': 'b2\n' })
    hook(c, 'verify-merged', 'process.exit(1)\n')
    const r = await c.runQueue(['--verify-merged-when', 'code', '--docs-glob', '*.md'])
    assert.equal(r.code, 0, both(r))
    assert.equal(c.merged(), true)
  })

  test('always 는 문서 PR 도 검사한다', async (t) => {
    const c = setup(t)
    c.branches({ 'README.md': 'x\n' }, { 'b.txt': 'b2\n' })
    hook(c, 'verify-merged', 'process.exit(6)\n')
    const r = await c.runQueue(['--verify-merged-when', 'always', '--docs-glob', '*.md'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, '검사 실패(종료 코드 6)')
  })

  test('after-queue 핸들러의 code_prs 에서 문서 PR 을 뺀다', async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, 'after.txt')
    c.branches({ 'docs/a.md': 'x\n' }, { 'b.txt': 'b2\n' })
    hook(c, 'after-queue', recordInput(seen))
    const r = await c.runQueue(['--docs-glob', 'docs/*'])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, 'utf8')) as Json
    assert.deepEqual(input.merged_prs, [1])
    assert.deepEqual(input.code_prs, [])
  })

  test('after-queue 핸들러의 code_prs 에 코드 PR 이 든다', async (t) => {
    const c = setup(t)
    const seen = join(c.tmp, 'after.txt')
    c.branches({ 'docs/a.md': 'x\n', 'c.py': 'c\n' }, { 'b.txt': 'b2\n' })
    hook(c, 'after-queue', recordInput(seen))
    const r = await c.runQueue(['--docs-glob', 'docs/*'])
    assert.equal(r.code, 0, both(r))
    const input = JSON.parse(readFileSync(seen, 'utf8')) as Json
    assert.deepEqual(input.merged_prs, [1])
    assert.deepEqual(input.code_prs, [1])
  })

  test('시작할 때 죽은 실행이 남긴 사본만 지운다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'b.txt': 'b2\n' })
    const gonePid = await new Promise<number>((resolve) => {
      const gone = spawn('true')
      gone.on('exit', () => resolve(gone.pid as number))
    })
    const real = realpathSync(c.tmp)
    const dead = join(real, `merge-queue-pr9-${gonePid}`)
    const alive = join(real, `merge-queue-pr8-${process.pid}`)
    for (const copy of [dead, alive]) c.git(['worktree', 'add', '-q', '--detach', copy, 'main'])
    const r = await c.runQueue(['--stop-on-overlap'])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, `끝난 실행(pid ${gonePid})이 남긴 사본을 지웠다: ${dead}`)
    assert.equal(existsSync(dead), false)
    assert.equal(existsSync(alive), true)
    assert.equal(c.worktreeCount(), 2)
  })

  test('검사 중에 SIGTERM 을 받으면 사본을 지우고 143 으로 끝난다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'a.txt': `main\n${FIVE}` })
    const seen = join(c.tmp, 'seen.txt')
    // 핸들러는 사본 경로를 적고 기다린다. 그 자식은 큐가 끝난 뒤에도 출력 파이프를 쥐므로 close 대신 exit 를 기다린다
    hook(c, 'verify-merged', [
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(seen)}, process.cwd())`,
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const args = ['--repo', c.repo, '--threads-cmd', 'echo 0', '--no-sweep', '1']
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args], { env: c.env, stdio: 'ignore' })
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
    const deadline = Date.now() + 30_000
    while (!(existsSync(seen) && readFileSync(seen, 'utf8').trim()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    const copy = readFileSync(seen, 'utf8').trim()
    assert.equal(existsSync(copy), true, '검사가 도는 동안에는 사본이 있어야 한다')
    child.kill('SIGTERM')
    assert.equal(await exited, 143)
    assert.equal(existsSync(copy), false)
    assert.equal(c.worktreeCount(), 1)
    assert.equal(c.merged(), false)
  })

  test('--copy-dir 의 상대경로는 --repo 기준이다', async (t) => {
    const c = setup(t)
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'a.txt': `main\n${FIVE}` })
    const seen = join(c.tmp, 'seen.txt')
    hook(c, 'verify-merged', ["import { writeFileSync } from 'node:fs'", `writeFileSync(${JSON.stringify(seen)}, process.cwd())`].join('\n'))
    const r = await c.runQueue(['--copy-dir', 'worktrees/repo'])
    assert.equal(r.code, 0, both(r))
    assert.equal(dirname(readFileSync(seen, 'utf8').trim()), realpathSync(join(c.repo, 'worktrees', 'repo')))
  })
})

describe('merge_queue 문서 PR 갱신', { skip: !HAS_TOOLS && 'jq 와 bash 가 필요하다', concurrency: 4 }, () => {
  // update-branch 가 돌려줄 실제 커밋을 준비한다. 처음 조회하는 PR HEAD 는 갱신 전 값이다
  function docsOverlap(c: Ctx, clean = 'CLEAN'): void {
    c.branches({ 'a.txt': `${FIVE}feat\n` }, { 'a.txt': `main\n${FIVE}` })
    c.git(['checkout', '-q', 'feat'])
    c.git(['merge', '-q', '--no-edit', 'main'])
    c.git(['push', '-q', 'origin', 'feat'])
    patchPr(c, { mergeStateStatus: clean, after_update_head: c.git(['rev-parse', 'HEAD']), statusCheckRollup: [CI], after_update: [CI] }, 1)
  }

  test('겹친 문서 PR 은 CLEAN 일 때 검사한 HEAD 로 base 를 합치고 새 CI 를 기다려 머지한다', async (t) => {
    const c = setup(t)
    docsOverlap(c)
    const old = (c.state()['1'] as Json).headRefOid as string
    const r = await c.runQueue(['--update-docs-on-overlap', '--docs-glob', '*.txt', '--required', 'CI', '--stop-on-overlap'])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, 'update-branch 후 체크를 다시 기다린다')
    has(c.log(), `pulls.updateBranch {"slug":"owner/repo","host":"git.example.com"} 1 ${old}\n`)
    assert.equal(count(c.log(), 'pulls.updateBranch '), 1, c.log())
    assert.equal(c.merged(), true)
  })

  test('CLEAN 이 아니면 합치지 않고 멈춘다', async (t) => {
    const c = setup(t)
    docsOverlap(c, 'BLOCKED')
    const r = await c.runQueue(['--update-docs-on-overlap', '--docs-glob', '*.txt', '--required', 'CI'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'STOP 1 문서 PR 을 갱신하려면 GitHub CLEAN 이 필요하다(현재 BLOCKED)')
    lacks(c.log(), 'pulls.updateBranch')
    assert.equal(c.merged(), false)
  })

  test('필수 체크 목록이 없으면 멈춘다', async (t) => {
    const c = setup(t)
    docsOverlap(c)
    const r = await c.runQueue(['--update-docs-on-overlap', '--docs-glob', '*.txt'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, '필수 체크 목록이 필요하다')
    assert.equal(c.merged(), false)
  })

  test('합친 뒤 새 CI 가 실패하면 멈춘다', async (t) => {
    const c = setup(t)
    docsOverlap(c)
    patchPr(c, { after_update: [{ ...CI, conclusion: 'FAILURE' }] })
    const r = await c.runQueue(['--update-docs-on-overlap', '--docs-glob', '*.txt', '--required', 'CI'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, '실패한 체크')
    assert.equal(c.merged(), false)
  })
})

describe('merge_queue 와 진짜 판정 명령', { skip: !HAS_TOOLS && 'jq 와 bash 가 필요하다', concurrency: 4 }, () => {
  function judgeQueue(c: Ctx, extra: string[] = []): Promise<Done> {
    return c.runQueue(['--required', 'CI', '--require-up-to-date', '--up-to-date-when', 'overlap', ...extra])
  }

  // 다른 사람이 origin/main 에 커밋을 올리는 것을 흉내 내는 셸 명령
  function pushFromAnotherClone(c: Ctx, name: string, text: string): string {
    const other = join(c.tmp, 'other')
    return (
      `git clone -q ${c.git(['remote', 'get-url', 'origin'])} ${other} && cd ${other} && mkdir -p $(dirname ${name}) ` +
      `&& echo ${text} > ${name} && git add -A && git commit -q -m moved && git push -q origin HEAD:main`
    )
  }

  test('단위가 다르면 갱신 없이 머지한다', async (t) => {
    const c = setup(t)
    c.branches({ 'modules/api/A.java': 'a\n' }, { 'modules/web/W.java': 'w\n' })
    patchPr(c, { statusCheckRollup: [CI] }, 1)
    const r = await judgeQueue(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, '1 판정: 바로 머지')
    lacks(c.log(), 'pulls.updateBranch')
    assert.equal(c.merged(), true)
  })

  test('머지 직전에 origin 이 움직이면 다시 판정한다', async (t) => {
    const c = setup(t)
    c.branches({ 'modules/api/A.java': 'a\n' }, { 'modules/web/W.java': 'w\n' })
    patchPr(c, { statusCheckRollup: [CI] }, 1)
    hook(c, 'before-merge', [
      "import { execFileSync } from 'node:child_process'",
      `execFileSync('sh', ['-c', ${JSON.stringify(pushFromAnotherClone(c, 'modules/db/D.java', 'd'))}], { stdio: 'inherit' })`,
    ].join('\n'))
    const r = await judgeQueue(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, '1 판정한 뒤 base(main) 가 움직였다. 새로 들어온 변경으로 다시 판정한다')
    assert.equal(count(r.stdout, '1 판정: 바로 머지'), 2, r.stdout)
    lacks(c.log(), 'pulls.updateBranch')
    assert.equal(c.merged(), true)
  })

  test('단위가 겹치면 갱신하고 새 HEAD 로 머지한다', async (t) => {
    const c = setup(t)
    c.branches({ 'modules/api/A.java': 'a\n' }, { 'modules/api/B.java': 'b\n' })
    // update-branch 가 돌려줄 실제 커밋을 준비한다
    c.git(['checkout', '-q', 'feat'])
    c.git(['merge', '-q', '--no-edit', 'main'])
    c.git(['push', '-q', 'origin', 'feat'])
    const next = c.git(['rev-parse', 'HEAD'])
    patchPr(c, { statusCheckRollup: [CI], after_update_head: next, after_update: [CI] }, 1)
    const r = await judgeQueue(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, '1 판정: 갱신 필요(단위 겹침: api)')
    assert.equal(count(c.log(), 'pulls.updateBranch'), 1, c.log())
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${next}"}`)
  })
})

// 계약 머리 자동 합치기(lib/pr/contract-merge.ts). 차례가 온 PR 이 뒤처졌고 충돌 파일이 계약 파일뿐이면 update-branch 대신 로컬에서 합쳐 push 한다
describe('merge_queue 계약 머리 자동 합치기', { skip: !HAS_TOOLS && 'jq 와 bash 가 필요하다', concurrency: 4 }, () => {
  const RESOLVE = "printf 'version: 3\\n' > contracts/a.yaml && git add contracts/a.yaml"
  // 설정은 branches 뒤에 쓴다. 먼저 쓰면 feat 커밋에 들어가 main 으로 돌아올 때 사라진다
  function contracts(c: Ctx, command = RESOLVE): void {
    mkdirSync(join(c.repo, '.orch'), { recursive: true })
    writeFileSync(join(c.repo, '.orch', 'config.json'), JSON.stringify({ contracts: { merge_command: command, paths: '^contracts/' } }))
  }
  const run = (c: Ctx) =>
    spawnDone([process.execPath, FUNCTION_RUNNER, '--repo', c.repo, '--threads-cmd', 'echo 0', '--no-sweep', '--required', 'CI', '--require-up-to-date', '1'], { env: c.env })

  test('계약 파일만 충돌하면 로컬에서 합쳐 push 하고 새 HEAD 로 머지한다', async (t) => {
    const c = setup(t)
    c.branches({ 'contracts/a.yaml': 'version: 2-feat\n' }, { 'contracts/a.yaml': 'version: 2-main\n' })
    contracts(c)
    const origin = `${c.repo}-origin.git`
    patchPr(c, { head_from: origin, update_fails: 'merge conflict', statusCheckRollup: [CI] }, 1)
    const before = (c.state()['1'] as Json).headRefOid as string
    const r = await run(c)
    assert.equal(r.code, 0, both(r))
    has(r.stdout, 'CONTRACT-MERGED')
    lacks(c.log(), 'pulls.updateBranch')
    // 머지 뒤 큐가 원격 브랜치를 지우므로 가짜 gh 가 읽어 둔 HEAD 를 본다
    const head = (c.state()['1'] as Json).headRefOid as string
    assert.notEqual(head, before)
    assert.equal(c.git(['--git-dir', origin, 'rev-list', '--parents', '-n', '1', head]).split(' ').length, 3)
    assert.equal(c.git(['--git-dir', origin, 'show', `${head}:contracts/a.yaml`]), 'version: 3')
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${head}"}`)
    assert.equal(c.worktreeCount(), 1)
  })

  test('다른 파일도 충돌하면 합치지 않고 지금처럼 update-branch 충돌로 멈춘다', async (t) => {
    const c = setup(t)
    c.branches(
      { 'contracts/a.yaml': 'version: 2-feat\n', 'a.txt': '1\n2\nfeat\n4\n5\n' },
      { 'contracts/a.yaml': 'version: 2-main\n', 'a.txt': '1\n2\nmain\n4\n5\n' },
    )
    contracts(c)
    patchPr(c, { update_fails: 'merge conflict', statusCheckRollup: [CI] }, 1)
    const r = await run(c)
    assert.equal(r.code, 1, both(r))
    lacks(r.stdout, 'CONTRACT-MERGED')
    has(c.log(), 'pulls.updateBranch')
    has(r.stdout, 'CONFLICT 1 update-branch 가 충돌로 실패했다')
  })

  test('합치기 명령이 실패하면 CONTRACT-MERGE-FAIL 을 남기고 update-branch 로 간다', async (t) => {
    const c = setup(t)
    c.branches({ 'contracts/a.yaml': 'version: 2-feat\n' }, { 'contracts/a.yaml': 'version: 2-main\n' })
    contracts(c, 'exit 1')
    patchPr(c, { update_fails: 'merge conflict', statusCheckRollup: [CI] }, 1)
    const r = await run(c)
    assert.equal(r.code, 1, both(r))
    has(r.stdout, 'CONTRACT-MERGE-FAIL 합치기 명령이 종료 코드 1 로 끝났다')
    has(r.stdout, 'CONFLICT 1 update-branch 가 충돌로 실패했다')
    assert.equal(c.worktreeCount(), 1)
  })
})

describe('merge_queue 검사 중 들어온 기준 브랜치 합치기', { skip: !HAS_TOOLS && 'jq 와 bash 가 필요하다', concurrency: 4 }, () => {
  // 검사하던 HEAD 위에 base 를 합친 merge 커밋을 만든다(push 는 하지 않는다). committer 로 누가 만들었는지 흉내 낸다.
  // GitHub 의 update-branch 는 committer 가 noreply@github.com(web-flow)이고, worker 가 로컬에서 합치면 자기 주소다
  function baseMerge(c: Ctx, committer: string): string {
    const head = (c.state()['1'] as Json).headRefOid as string
    const tree = c.git(['merge-tree', '--write-tree', head, 'origin/main'])
    const done = spawnSync('git', ['commit-tree', tree, '-p', head, '-p', 'origin/main', '-m', "Merge branch 'main' into feat"],
      { cwd: c.repo, env: { ...c.env, GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: committer }, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    return done.stdout.trim()
  }

  // 처음 낸 before-merge 에서만 그 커밋을 origin 의 PR 브랜치로 push 하고 가짜 gh 의 PR HEAD 를 옮긴다.
  // 큐가 HEAD 를 읽은 뒤 바깥에서 HEAD 가 바뀐 상황이다(다른 맥의 상주 루프 최신화, worker 의 push)
  function moveHeadOnce(c: Ctx, sha: string): void {
    const marker = join(c.tmp, 'moved')
    hook(c, 'before-merge', [
      "import { execFileSync } from 'node:child_process'",
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs'",
      `if (!existsSync(${JSON.stringify(marker)})) {`,
      `  writeFileSync(${JSON.stringify(marker)}, '')`,
      `  execFileSync('git', ['push', '-q', 'origin', ${JSON.stringify(`${sha}:refs/heads/feat`)}], { cwd: ${JSON.stringify(c.repo)} })`,
      `  const state = JSON.parse(readFileSync(${JSON.stringify(c.stateFile)}, 'utf8'))`,
      `  state['1'].headRefOid = ${JSON.stringify(sha)}`,
      `  writeFileSync(${JSON.stringify(c.stateFile)}, JSON.stringify(state))`,
      '}',
    ].join('\n'))
  }

  test('GitHub 가 기준 브랜치만 합친 커밋으로 HEAD 가 바뀌면 떨어뜨리지 않고 새 HEAD 로 검사를 이어 가 머지한다', async (t) => {
    const c = setup(t)
    c.branches({ 'c.txt': 'c\n' }, { 'd.txt': 'd\n' })
    const old = (c.state()['1'] as Json).headRefOid as string
    const merged = baseMerge(c, 'noreply@github.com')
    moveHeadOnce(c, merged)
    const r = await c.runQueue([])
    assert.equal(r.code, 0, both(r))
    has(r.stdout, `1 GitHub 가 기준 브랜치를 합친 HEAD ${merged.slice(0, 8)} 에서 검사를 이어 간다(검사하던 HEAD ${old.slice(0, 8)})`)
    lacks(r.stdout, '검사 중 HEAD 가 바뀌었다')
    has(c.log(), `pulls.merge 1 {"method":"merge","matchHead":"${merged}"}`)
  })

  test('worker 가 기준 브랜치를 로컬에서 합쳐 push 하면 지금처럼 검사 중 HEAD 변경으로 떨어뜨린다', async (t) => {
    const c = setup(t)
    c.branches({ 'c.txt': 'c\n' }, { 'd.txt': 'd\n' })
    const old = (c.state()['1'] as Json).headRefOid as string
    const merged = baseMerge(c, 't@x')
    moveHeadOnce(c, merged)
    // --stop-on-hold 로 보류 뒤 다시 판정하지 않게 해, 이 HEAD 변경으로 떨어뜨렸는지만 본다
    const r = await c.runQueue(['--stop-on-hold'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, `STOP 1 검사 중 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${merged.slice(0, 8)}`)
    lacks(r.stdout, '검사를 이어 간다')
    assert.equal(c.merged(), false)
  })

  test('worker 나 사람이 내용을 바꾼 커밋을 push 하면 지금처럼 검사 중 HEAD 변경으로 떨어뜨린다', async (t) => {
    const c = setup(t)
    c.branches({ 'c.txt': 'c\n' }, { 'd.txt': 'd\n' })
    const old = (c.state()['1'] as Json).headRefOid as string
    const tree = c.git(['rev-parse', `${old}^{tree}`])
    // GitHub 웹 편집처럼 committer 가 GitHub 여도 부모가 하나인 내용 커밋은 기준 브랜치 합치기가 아니다
    const done = spawnSync('git', ['commit-tree', tree, '-p', old, '-m', 'fix'],
      { cwd: c.repo, env: { ...c.env, GIT_COMMITTER_EMAIL: 'noreply@github.com' }, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    const pushed = done.stdout.trim()
    moveHeadOnce(c, pushed)
    const r = await c.runQueue(['--stop-on-hold'])
    assert.equal(r.code, 1, both(r))
    has(r.stdout, `STOP 1 검사 중 HEAD 가 바뀌었다 checked=${old.slice(0, 8)} now=${pushed.slice(0, 8)}`)
    lacks(r.stdout, '검사를 이어 간다')
    assert.equal(c.merged(), false)
  })
})
