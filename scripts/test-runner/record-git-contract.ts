#!/usr/bin/env node
// git 메모리 가짜(modules/testkit/git-memory.ts)의 계약 기대값을 실제 git 으로 한 번 기록한다.
//   node scripts/test-runner/record-git-contract.ts          기록해 modules/testkit/tests/git-memory-contract.json 을 다시 쓴다
//   node scripts/test-runner/record-git-contract.ts --check  기록만 하고 파일과 다르면 종료 코드 1
// 테스트(modules/testkit/tests/git-memory.spec.ts)는 이 파일이 남긴 기록을 가짜에 다시 돌려 대조한다. 테스트는 실제 git 을 띄우지 않는다.
// 가짜가 지원하는 명령을 더하면 아래 STEPS 에 같은 명령을 더하고 이 스크립트를 다시 돌린다.
//
// 기록의 정규화: 임시 폴더는 <root>, 40자리 커밋 id 는 처음 나온 순서로 <c1>, <c2> ..., 그 앞 7자리는 <c1:short> 다.
// 가짜의 커밋 id 는 실제 git 과 다르므로 값이 아니라 같은 커밋을 같은 자리에서 가리키는지를 본다. 파일 내용 id(diff 의 index 줄)는 같은 값이라 그대로 둔다.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Step = { cwd: string; git: string[]; stderr?: boolean; note: string } | { write: string; text: string } | { rm: string }
export type Recorded = Step & { expect?: { code: number; stdout: string; stderr?: string } }

const OUT = fileURLToPath(new URL('../../modules/testkit/tests/git-memory-contract.json', import.meta.url))
const GITCONFIG = fileURLToPath(new URL('../../modules/testkit/gitconfig', import.meta.url))

// 넘기기와 중계 흐름이 부르는 꼴을 그대로 적는다. cwd 와 경로는 임시 폴더(<root>) 기준이다
const g = (cwd: string, note: string, ...args: string[]): Step => ({ cwd, git: args, note })
const gErr = (cwd: string, note: string, ...args: string[]): Step => ({ cwd, git: args, note, stderr: true })
export const STEPS: Step[] = [
  g('.', 'bare 저장소를 만든다', 'init', '-q', '--bare', '-b', 'main', 'origin.git'),
  g('.', '보내는 맥 저장소를 만든다', 'init', '-q', '-b', 'main', 'a'),
  g('a', '원격을 더한다', 'remote', 'add', 'origin', '<root>/origin.git'),
  g('a', '원격 주소를 읽는다', 'remote', 'get-url', 'origin'),
  gErr('a', '없는 원격 주소', 'remote', 'get-url', 'upstream'),
  g('a', '빈 커밋', 'commit', '-q', '--allow-empty', '-m', 'init'),
  g('a', 'main 을 올린다', 'push', '-q', 'origin', 'HEAD:refs/heads/main'),
  g('a', '새 브랜치의 워크트리', 'worktree', 'add', '-q', '-b', 'feat/x', '<root>/wt-x'),
  g('wt-x', '워크트리에서 빈 커밋', 'commit', '-q', '--allow-empty', '-m', 'work'),
  g('wt-x', '브랜치를 올린다', 'push', '-q', 'origin', 'feat/x'),
  g('a', '원격 브랜치 끝', 'ls-remote', 'origin', 'refs/heads/feat/x'),
  g('a', '없는 원격 브랜치', 'ls-remote', 'origin', 'refs/heads/feat/none'),
  g('a', '워크트리 목록', 'worktree', 'list', '--porcelain'),
  g('a', '주 checkout 의 공통 git 폴더', 'rev-parse', '--path-format=absolute', '--git-common-dir'),
  g('wt-x', '연결 워크트리의 공통 git 폴더', 'rev-parse', '--path-format=absolute', '--git-common-dir'),
  g('wt-x', '워크트리 최상위', 'rev-parse', '--show-toplevel'),
  g('a', '작업 트리 안인가', 'rev-parse', '--is-inside-work-tree'),
  g('a', 'git 폴더', 'rev-parse', '--git-dir'),
  g('a', 'exclude 파일 자리', 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'),
  g('wt-x', 'HEAD 확인', 'rev-parse', '--verify', '--quiet', 'HEAD'),
  g('a', '로컬 브랜치 확인', 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/x'),
  g('a', '없는 로컬 브랜치', 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/none'),
  g('wt-x', '깨끗한 상태', 'status', '--porcelain'),
  { write: 'wt-x/dirty.txt', text: 'x\n' },
  { write: 'wt-x/docs/a.md', text: '첫 줄\n둘째 줄\n' },
  g('wt-x', '추적하지 않는 파일과 폴더', 'status', '--porcelain'),
  g('wt-x', '모두 스테이징', 'add', '-A'),
  g('wt-x', '스테이징한 상태', 'status', '--porcelain'),
  g('wt-x', '스테이징한 이름', 'diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=ACMT'),
  g('wt-x', '스테이징한 diff', '-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--text', '--no-textconv', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'),
  g('wt-x', '스테이징을 푼다', 'reset', '-q'),
  g('wt-x', '푼 뒤 상태', 'status', '--porcelain'),
  g('wt-x', '다시 스테이징', 'add', '-A'),
  g('wt-x', '훅 없이 커밋', 'commit', '-q', '--no-verify', '-m', 'wip: 진행 중'),
  g('wt-x', '커밋 id', 'rev-parse', 'HEAD'),
  g('wt-x', '짧은 커밋 id', 'rev-parse', '--short', 'HEAD'),
  g('wt-x', '바꿀 것 없는 커밋', 'commit', '-q', '-m', 'none'),
  { write: 'wt-x/docs/a.md', text: '첫 줄\n고친 줄\n셋째 줄\n' },
  { rm: 'wt-x/dirty.txt' },
  g('wt-x', '고치고 지운 상태', 'status', '--porcelain'),
  g('wt-x', '다시 모두 스테이징', 'add', '-A'),
  g('wt-x', '고친 diff', '-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--text', '--no-textconv', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'),
  g('wt-x', '고친 이름(ACMT)', 'diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=ACMT'),
  g('wt-x', '두 번째 커밋', 'commit', '-q', '--no-verify', '-m', 'fix: 고친 줄\n\n본문 줄'),
  g('wt-x', 'push 하지 않은 커밋의 메시지', '-c', 'core.quotePath=false', 'log', '--format=%B', 'HEAD', '--not', '--remotes=origin'),
  g(
    'wt-x',
    'push 하지 않은 커밋의 파일 이름',
    '-c',
    'core.quotePath=false',
    'log',
    '--format=',
    '--name-only',
    '-z',
    '--no-renames',
    '--diff-filter=ACMT',
    '--diff-merges=first-parent',
    'HEAD',
    '--not',
    '--remotes=origin',
  ),
  g(
    'wt-x',
    'push 하지 않은 커밋의 패치',
    '-c',
    'core.quotePath=false',
    'log',
    '--format=',
    '-p',
    '-U0',
    '--text',
    '--no-textconv',
    '--no-color',
    '--no-ext-diff',
    '--no-renames',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--diff-merges=first-parent',
    'HEAD',
    '--not',
    '--remotes=origin',
  ),
  g('wt-x', '마지막 커밋 제목', 'log', '-1', '--format=%s'),
  g('wt-x', '커밋의 파일', 'show', 'HEAD:docs/a.md'),
  gErr('wt-x', '커밋에 없는 파일', 'show', 'HEAD:none.txt'),
  g('wt-x', '아는 커밋', 'cat-file', '-e', 'HEAD^{commit}'),
  g('wt-x', '로컬 끝을 올린다', 'push', '-q', 'origin', 'HEAD:refs/heads/feat/x'),
  g('.', '받는 맥 저장소', 'init', '-q', '-b', 'main', 'b'),
  g('b', '받는 맥의 원격', 'remote', 'add', 'origin', '<root>/origin.git'),
  g('b', '브랜치를 받는다', 'fetch', '-q', 'origin', 'feat/x'),
  g('b', '받은 끝의 제목', 'log', '-1', '--format=%s', 'FETCH_HEAD'),
  g('b', '받은 끝으로 워크트리', 'worktree', 'add', '-q', '-b', 'feat/x', '<root>/wt-b', 'FETCH_HEAD'),
  g('wt-b', '받은 파일', 'show', 'HEAD:docs/a.md'),
  g('wt-b', '받은 워크트리 상태', 'status', '--porcelain'),
  g('b', '받는 맥의 워크트리 목록', 'worktree', 'list', '--porcelain'),
  g('wt-b', '받는 맥에서 커밋', 'commit', '-q', '--allow-empty', '-m', 'home work'),
  g('wt-x', '보내는 맥에서 다른 커밋', 'commit', '-q', '--allow-empty', '-m', 'other'),
  g('wt-x', '보내는 맥이 먼저 올린다', 'push', '-q', 'origin', 'feat/x'),
  gErr('wt-b', '앞서간 원격에 push 는 거절된다', 'push', '-q', 'origin', 'HEAD:refs/heads/feat/x'),
  g('b', '모르는 커밋', 'cat-file', '-e', 'refs/heads/none^{commit}'),
  g('wt-b', '다른 브랜치의 워크트리', 'worktree', 'add', '-q', '-b', 'feat/x-follow', '<root>/wt-follow', 'feat/x'),
  { write: 'wt-follow/follow.txt', text: '후속\n' },
  g('wt-follow', '후속 워크트리 상태', 'status', '--porcelain'),
  g('b', '워크트리를 지운다', 'worktree', 'remove', '--force', '<root>/wt-follow'),
  g('b', '지운 뒤 목록', 'worktree', 'list', '--porcelain'),
  g('a', '브랜치를 만든다', 'branch', 'feat/none'),
  g('a', '만든 브랜치 확인', 'rev-parse', '--verify', '--quiet', 'refs/heads/feat/none'),
  { write: 'a/.orch/board.json', text: '{}\n' },
  g('a', '주 checkout 의 추적하지 않는 폴더', 'status', '--porcelain'),
  g('a', '무시하지 않은 폴더', 'check-ignore', '-q', '--no-index', '.orch/'),
  { write: 'a/.git/info/exclude', text: '# git ls-files --others --exclude-from=.git/info/exclude\n.orch/\n' },
  g('a', '무시한 폴더', 'check-ignore', '-q', '--no-index', '.orch/'),
  g('a', '무시한 뒤 상태', 'status', '--porcelain'),
  gErr('.', 'git 밖', 'rev-parse', '--show-toplevel'),
]

// 기록과 대조가 함께 쓰는 정규화. 테스트도 이 함수를 쓴다
export function normalizer(root: string): (text: string) => string {
  const ids = new Map<string, string>()
  return (text) => {
    let out = text.split(root).join('<root>')
    out = out.replace(/\b[0-9a-f]{40}\b/g, (sha) => {
      if (!ids.has(sha)) ids.set(sha, `<c${ids.size + 1}>`)
      return ids.get(sha)!
    })
    for (const [sha, name] of ids) out = out.replace(new RegExp(`\\b${sha.slice(0, 7)}\\b`, 'g'), `${name.slice(0, -1)}:short>`)
    return out
  }
}

export const expandArgs = (args: string[], root: string) => args.map((a) => a.split('<root>').join(root))

function record(): Recorded[] {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'git-contract-')))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: GITCONFIG,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    LC_ALL: 'C',
  }
  delete env.GIT_DIR
  const norm = normalizer(root)
  try {
    return STEPS.map((step) => {
      if ('write' in step) {
        mkdirSync(dirname(join(root, step.write)), { recursive: true })
        writeFileSync(join(root, step.write), step.text)
        return step
      }
      if ('rm' in step) {
        rmSync(join(root, step.rm))
        return step
      }
      const done = spawnSync('git', expandArgs(step.git, root), { cwd: join(root, step.cwd), env, encoding: 'utf8' })
      const expect = { code: done.status ?? 1, stdout: norm(done.stdout), ...(step.stderr ? { stderr: norm(done.stderr) } : {}) }
      return { ...step, expect }
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const version = spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout.trim()
  const text = JSON.stringify({ git: version, steps: record() }, null, 1) + '\n'
  if (process.argv.includes('--check')) {
    const same = readFileSync(OUT, 'utf8').replace(/"git": "[^"]*"/, '') === text.replace(/"git": "[^"]*"/, '')
    process.stdout.write(same ? 'GIT-CONTRACT 같다\n' : 'GIT-CONTRACT 다르다. 인자 없이 다시 기록한다\n')
    process.exitCode = same ? 0 : 1
  } else {
    writeFileSync(OUT, text)
    process.stdout.write(`GIT-CONTRACT ${OUT} 에 ${STEPS.length}단계를 기록했다 (${version})\n`)
  }
}
