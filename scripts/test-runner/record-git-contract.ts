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

// env 는 그 단계에만 더하는 환경 변수다(커밋 시각 GIT_COMMITTER_DATE 처럼). 대조할 때도 가짜에 같은 값을 준다
// input 은 그 단계의 표준 입력이다(check-ignore --stdin)
export type Step = { cwd: string; git: string[]; stderr?: boolean; note: string; env?: Record<string, string>; input?: string } | { write: string; text: string } | { rm: string }
export type Recorded = Step & { expect?: { code: number; stdout: string; stderr?: string } }

const OUT = fileURLToPath(new URL('../../modules/testkit/tests/git-memory-contract.json', import.meta.url))
const GITCONFIG = fileURLToPath(new URL('../../modules/testkit/gitconfig', import.meta.url))

// 넘기기와 중계 흐름이 부르는 꼴을 그대로 적는다. cwd 와 경로는 임시 폴더(<root>) 기준이다
const g = (cwd: string, note: string, ...args: string[]): Step => ({ cwd, git: args, note })
const gErr = (cwd: string, note: string, ...args: string[]): Step => ({ cwd, git: args, note, stderr: true })
const gIn = (cwd: string, note: string, input: string, ...args: string[]): Step => ({ cwd, git: args, note, input })
const gAt = (cwd: string, note: string, date: string, ...args: string[]): Step => ({ cwd, git: args, note, env: { GIT_COMMITTER_DATE: date } })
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
  g('a', '절대경로 git 폴더', 'rev-parse', '--absolute-git-dir'),
  g('wt-x', '연결 워크트리의 절대경로 git 폴더', 'rev-parse', '--absolute-git-dir'),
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
  // 정리 도구(cleanup sweep, remove-worktree)와 그 테스트가 부르는 꼴
  g('.', '정리용 bare 저장소', 'init', '-q', '--bare', '-b', 'main', 'c.git'),
  g('.', '빈 저장소를 clone 한다', 'clone', '-q', '<root>/c.git', 'c'),
  g('c', '첫 커밋', 'commit', '-q', '--allow-empty', '-m', 'init'),
  g('c', 'upstream 을 두고 올린다', 'push', '-q', '-u', 'origin', 'main'),
  g('c', '지금 브랜치', 'branch', '--show-current'),
  g('c', '원격 추적 브랜치에서 만든 워크트리', 'worktree', 'add', '-q', '-b', 'feat', '<root>/c-feat', 'origin/main'),
  g('c-feat', '새 워크트리의 reflog', 'reflog', 'show', '--format=%gs', 'HEAD'),
  g('c', '자동으로 둔 upstream', 'for-each-ref', '--format=%(refname:short)%00%(upstream)|%(upstream:short)|%(upstream:track)', 'refs/heads/'),
  { write: 'c-feat/f.txt', text: 'f\n' },
  g('c-feat', '경로 하나를 스테이징', 'add', 'f.txt'),
  g('c-feat', '파일 커밋', 'commit', '-q', '-m', 'feat one'),
  g('c-feat', '빈 커밋', 'commit', '-q', '--allow-empty', '-m', 'feat two'),
  g('c-feat', 'upstream 을 바꿔 올린다', 'push', '-q', '-u', 'origin', 'feat'),
  g('c', 'upstream 을 따라가는 브랜치', 'branch', '-q', '--track', 't', 'origin/main'),
  g('c', 'main 에 커밋', 'commit', '-q', '--allow-empty', '-m', 'main two'),
  g('c', '인자 없이 올린다', 'push', '-q'),
  g('c-feat', '올리지 않은 커밋', 'commit', '-q', '--allow-empty', '-m', 'feat three'),
  g('c', '앞서고 뒤진 수', 'for-each-ref', '--format=%(refname:short)|%(upstream:track)', 'refs/heads/'),
  g('c', 'cherry', 'cherry', 'origin/main', 'feat'),
  g('c', 'base 에 없는 커밋 수', 'rev-list', '--count', 'origin/main..feat'),
  g('c', '원격에 없는 커밋', 'rev-list', 'feat', '--not', '--remotes'),
  g('c', '조상이다', 'merge-base', '--is-ancestor', 'origin/main', 'main'),
  g('c', '조상이 아니다', 'merge-base', '--is-ancestor', 'feat', 'origin/main'),
  gErr('c', '모르는 커밋의 조상 판정', 'merge-base', '--is-ancestor', 'nope', 'main'),
  g('c', '그 커밋을 담은 원격 추적 브랜치', 'for-each-ref', '--contains', 'feat~1', '--format=%(refname)', 'refs/remotes/'),
  g('c', '있는 참조', 'show-ref', '--verify', '--quiet', 'refs/heads/feat'),
  g('c', '없는 참조', 'show-ref', '--verify', '--quiet', 'refs/heads/none'),
  gErr('c', '기호 참조가 아니다', 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
  g('c', '원격 브랜치 목록', 'ls-remote', '--heads', 'origin'),
  g('c', '사람이 읽는 워크트리 목록', 'worktree', 'list'),
  g('c', 'NUL 로 나눈 워크트리 목록', 'worktree', 'list', '--porcelain', '-z'),
  g('.', '브랜치를 골라 clone 한다', 'clone', '-q', '-b', 'feat', '<root>/c.git', 'd'),
  g('d', 'clone 의 reflog', 'reflog', 'show', '--format=%gs', 'HEAD'),
  g('d', '원격의 기본 브랜치', 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
  g('d', 'clone 의 참조', 'for-each-ref', '--format=%(refname)|%(upstream)|%(symref)'),
  g('d', '새 브랜치로 옮긴다', 'checkout', '-q', '-b', 'nb', 'origin/main'),
  g('d', '브랜치로 돌아간다', 'checkout', '-q', 'feat'),
  g('d', '병합 커밋', 'merge', '-q', '--no-ff', '-m', 'merge nb', 'nb'),
  g('d', '병합 커밋의 제목과 부모 수', 'log', '-1', '--format=%s'),
  g('d', '병합 커밋과 두 부모', 'rev-list', '--parents', '-n', '1', 'HEAD'),
  g('d', '충돌 없이 합친 트리', 'merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD~1', 'nb'),
  g('d', '앞으로만 가는 병합(이미 담았다)', 'merge', '--ff-only', '-q', 'origin/main'),
  g('d', 'detached 로 옮긴다', 'checkout', '-q', '--detach', 'origin/main'),
  g('d', '옮긴 기록', 'reflog', 'show', '--format=%gs', 'HEAD'),
  g('d', '브랜치 이름을 바꾼다', 'branch', '-m', 'nb', 'nb2'),
  g('d', '같은 이름으로 바꾼다', 'branch', '-m', 'nb2', 'nb2'),
  g('d', 'upstream 을 뗀다', 'branch', '--unset-upstream', 'nb2'),
  g('d', '바꾼 뒤 upstream', 'for-each-ref', '--format=%(refname:short)|%(upstream)', 'refs/heads/'),
  g('d', '설정 값', 'config', '--get', 'branch.feat.remote'),
  g('d', '없는 설정 값', 'config', '--get', 'branch.none.remote'),
  g('d', '설정을 쓴다', 'config', '--local', 'core.sshCommand', 'ssh -i /my/key'),
  g('d', '쓴 설정', 'config', '--get', 'core.sshCommand'),
  g('d', '참거짓 설정', 'config', '--local', '--type=bool', '--get', 'core.bare'),
  g('d', '켜지 않은 확장', 'config', '--local', '--type=bool', '--get', 'extensions.worktreeConfig'),
  g('d', '워크트리 하나의 워크트리 설정', 'config', '--worktree', '--get', 'core.sshCommand'),
  gErr('c', '워크트리 여럿의 워크트리 설정', 'config', '--worktree', '--get', 'core.sshCommand'),
  g('c', '워크트리 설정 확장을 켠다', 'config', '--local', 'extensions.worktreeConfig', 'true'),
  g('c-feat', '워크트리 설정을 쓴다', 'config', '--worktree', 'core.hooksPath', '/hooks/feat'),
  g('c-feat', '워크트리 설정을 읽는다', 'config', '--worktree', '--get', 'core.hooksPath'),
  g('c-feat', '범위 없이 읽으면 워크트리 설정이 보인다', 'config', '--get', 'core.hooksPath'),
  g('c-feat', '공유 설정에는 없다', 'config', '--local', '--get', 'core.hooksPath'),
  g('c', '다른 워크트리에는 없다', 'config', '--get', 'core.hooksPath'),
  g('c', '주 checkout 의 워크트리 설정', 'config', '--worktree', '--get', 'core.hooksPath'),
  g('c-feat', '워크트리 설정을 지운다', 'config', '--worktree', '--unset', 'core.hooksPath'),
  g('c-feat', '없는 워크트리 설정을 지운다', 'config', '--worktree', '--unset', 'core.hooksPath'),
  g('c-feat', '지운 뒤 읽는다', 'config', '--worktree', '--get', 'core.hooksPath'),
  g('d', '제목으로 찾은 원격 커밋', 'log', '--remotes', '--format=%s', '-F', '--grep=main two', '-1'),
  g('d', '제목이 없는 원격 커밋', 'log', '--remotes', '--format=%s', '-F', '--grep=nothing', '-1'),
  g('d', '받는 쪽 브랜치로 받는다', 'fetch', '-q', 'origin', 'refs/heads/feat:fromfeat'),
  g('d', '받은 브랜치', 'rev-parse', '--verify', '-q', 'refs/heads/fromfeat'),
  g('d', 'hard reset', 'reset', '-q', '--hard', 'origin/feat'),
  g('d', '트리 id', 'rev-parse', 'HEAD^{tree}'),
  g('d', '빈 트리로 커밋을 만든다', 'commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-p', 'HEAD', '-m', 'only remote'),
  g('d', '원격에만 브랜치를 둔다', 'push', '-q', 'origin', 'HEAD:refs/heads/only-remote'),
  g('d', '모든 원격 브랜치를 받는다', 'fetch', '-q', 'origin'),
  g('c', '원격 브랜치를 지운다', 'push', '-q', 'origin', '--delete', 'only-remote'),
  gErr('c', '없는 원격 브랜치를 지운다', 'push', '-q', 'origin', '--delete', 'only-remote'),
  gErr('c', '빈 src 로 지운다', 'push', '-q', 'origin', ':only-remote'),
  g('d', '지운 브랜치를 정리하며 받는다', 'fetch', '-q', '--prune', 'origin'),
  g('d', '남은 원격 추적 브랜치', 'for-each-ref', '--format=%(refname)', 'refs/remotes/'),
  g('c', '지울 브랜치의 커밋', 'rev-parse', 't'),
  g('c', '브랜치를 지운다', 'branch', '-D', 't'),
  gErr('c', '없는 브랜치를 지운다', 'branch', '-D', 't'),
  gErr('c', '워크트리가 쓰는 브랜치는 지우지 못한다', 'branch', '-D', 'feat'),
  g('c', 'detached 워크트리', 'worktree', 'add', '-q', '--detach', '<root>/c-det', 'origin/main'),
  g('c-det', 'detached 워크트리의 reflog', 'reflog', 'show', '--format=%gs', 'HEAD'),
  g('c', '추적하지 않는 새 브랜치 워크트리', 'worktree', 'add', '-q', '--no-track', '-b', 'nt', '<root>/c-nt', 'origin/main'),
  g('c', '추적하지 않는 브랜치의 upstream', 'for-each-ref', '--format=%(refname:short)|%(upstream)', 'refs/heads/nt'),
  gErr('c-nt', 'upstream 없이 인자 없는 push', 'push', '-q'),
  { rm: 'c-det' },
  gErr('c', '사라진 워크트리를 정리할 것', 'worktree', 'prune', '-v', '-n'),
  g('c', '사라진 워크트리 표시', 'worktree', 'list', '--porcelain'),
  gErr('c', '사라진 워크트리를 정리한다', 'worktree', 'prune', '-v'),
  gErr('c', '없는 폴더에서 부른다', '-C', '<root>/none', 'status', '--porcelain'),
  // 지시서 검사(spec-lint)와 그 테스트가 부르는 꼴
  g('.', '지시서 검사용 저장소', 'init', '-q', '-b', 'main', 'e'),
  { write: 'e/src/net/client.ts', text: 'export function connect() {}\n' },
  { write: 'e/src/kr.ts', text: 'export function get값() {}\n' },
  { write: 'e/docs/한글.md', text: '# 한글\n' },
  { write: 'e/a.b', text: 'x\n' },
  g('e', '모두 스테이징', 'add', '-A'),
  g('e', '색인의 파일 목록', 'ls-files'),
  g('e/src', '하위 폴더에서 본 색인 목록', 'ls-files'),
  g('e', '낱말이 있다', 'grep', '-qw', 'connect'),
  g('e', '낱말의 일부만 있다', 'grep', '-qw', 'conn'),
  g('e', '한글이 붙은 낱말이 있다', 'grep', '-qw', 'get값'),
  g('e', '한글이 붙은 낱말이 없다', 'grep', '-qw', 'put값'),
  g('e', '기준 커밋', 'commit', '-q', '-m', 'base'),
  g('e', '원격 추적 브랜치를 쓴다', 'update-ref', 'refs/remotes/origin/main', 'HEAD'),
  g('e', '원격 추적 브랜치를 옮겨 쓴다', 'update-ref', 'refs/remotes/origin/release', 'refs/remotes/origin/main'),
  g('e', '원격의 기본 브랜치를 쓴다', 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release'),
  g('e', '쓴 기본 브랜치', 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
  g('e', '커밋의 파일 목록', 'ls-tree', '-r', '--name-only', 'origin/main'),
  gErr('e', '없는 커밋의 파일 목록', 'ls-tree', '-r', '--name-only', 'origin/none'),
  g('e', '원격 추적 브랜치의 커밋', 'rev-parse', '--verify', '-q', 'origin/release^{commit}'),
  g('e', '없는 원격 추적 브랜치', 'rev-parse', '--verify', '-q', 'origin/none^{commit}'),
  g('e', '커밋 안 파일의 종류', 'cat-file', '-t', 'origin/main:src/net/client.ts'),
  g('e', '커밋 안 폴더의 종류', 'cat-file', '-t', 'origin/main:src/net'),
  gErr('e', '커밋에 없는 경로의 종류', 'cat-file', '-t', 'origin/main:none.md'),
  g('e', '원격 추적 브랜치의 파일', 'show', 'origin/release:src/net/client.ts'),
  g('e', '원격이 없는 원격 목록', 'remote'),
  g('e', '원격을 더한다(뒤 이름)', 'remote', 'add', 'zeta', 'https://example.invalid/z.git'),
  g('e', '원격을 더한다(앞 이름)', 'remote', 'add', 'alpha', 'https://example.invalid/a.git'),
  g('e', '원격 목록', 'remote'),
  // worker 워크트리 만들기(make-worktree)와 그 테스트가 부르는 꼴
  g('.', '워크트리 만들기용 원격', 'init', '-q', '--bare', '-b', 'main', 'mw-origin.git'),
  g('.', '원격을 복제한다', 'clone', '-q', '<root>/mw-origin.git', 'mw'),
  g('mw', '첫 커밋', 'commit', '-q', '--allow-empty', '-m', 'init'),
  g('mw', 'main 을 따라가게 올린다', 'push', '-q', '-u', 'origin', 'main'),
  g('mw', '이어 받을 브랜치를 올린다', 'push', '-q', 'origin', 'HEAD:feature/y'),
  g('mw', '브랜치를 명시해 다시 받는다', 'fetch', '-q', 'origin', '+refs/heads/feature/y:refs/remotes/origin/feature/y'),
  gErr('mw', '없는 원격 브랜치를 명시해 받는다', 'fetch', '-q', 'origin', '+refs/heads/feature/none:refs/remotes/origin/feature/none'),
  g('mw', '따라가지 않는 새 브랜치의 워크트리', 'worktree', 'add', '-q', '--no-track', '-b', 'feature/x', '<root>/mw-x', 'origin/main'),
  g('mw', '원격 브랜치를 따라가는 워크트리', 'worktree', 'add', '-q', '--track', '-b', 'feature/y', '<root>/mw-y', 'origin/feature/y'),
  gErr('mw-x', 'upstream 이 없는 브랜치', 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'),
  g('mw-y', 'upstream 이름', 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'),
  g('mw-y', 'upstream 커밋', 'rev-parse', '@{u}'),
  { write: 'mw-x/conf/local.json', text: '{}\n' },
  gErr('mw-x', '추적하지 않는 파일', 'ls-files', '--error-unmatch', 'conf/local.json'),
  g('mw-x', '설정 파일을 스테이징', 'add', 'conf/local.json'),
  g('mw-x', '추적하는 파일', 'ls-files', '--error-unmatch', 'conf/local.json'),
  g('mw-origin.git', '원격 브랜치를 지운다', 'update-ref', '-d', 'refs/heads/feature/y'),
  g('mw-origin.git', '없는 참조를 지운다', 'update-ref', '-d', 'refs/heads/feature/none'),
  gErr('mw', '지워진 원격 브랜치를 명시해 받는다', 'fetch', '-q', 'origin', '+refs/heads/feature/y:refs/remotes/origin/feature/y'),
  g('mw', '낡은 추적 브랜치는 남는다', 'rev-parse', '--verify', '-q', 'refs/remotes/origin/feature/y'),
  g('.', '올바른 브랜치 이름', 'check-ref-format', '--branch', 'feature/x'),
  gErr('.', '점 둘이 든 브랜치 이름', 'check-ref-format', '--branch', 'bad..name'),
  gErr('.', '- 로 시작하는 브랜치 이름', 'check-ref-format', '--branch', '-x'),
  // 상주 루프의 최신화와 멈춤 확인이 부르는 꼴(loop/steps/refresh.ts, lib/advance/movement.ts)
  g('.', '합쳐 볼 bare 저장소', 'init', '-q', '--bare', '-b', 'main', 'm.git'),
  g('.', '합쳐 볼 저장소', 'init', '-q', '-b', 'main', 'm'),
  g('m', '원격을 더한다', 'remote', 'add', 'origin', '<root>/m.git'),
  { write: 'm/v.txt', text: '1\n2\n3\n' },
  { write: 'm/a.txt', text: 'a\n' },
  g('m', '첫 파일들', 'add', '-A'),
  gAt('m', '시각을 정한 커밋', '2026-01-02T03:04:05Z', 'commit', '-q', '-m', 'base'),
  g('m', '커밋 시각(초)', 'log', '-1', '--format=%ct'),
  g('m', 'main 을 올린다', 'push', '-q', 'origin', 'HEAD:refs/heads/main'),
  g('m', '왼쪽 브랜치', 'checkout', '-q', '-b', 'left', 'main'),
  { write: 'm/v.txt', text: '1a\n2\n3\n' },
  g('m', '왼쪽 스테이징', 'add', '-A'),
  g('m', '왼쪽 커밋', 'commit', '-q', '-m', 'left'),
  g('m', '오른쪽 브랜치', 'checkout', '-q', '-b', 'right', 'main'),
  { write: 'm/v.txt', text: '1\n2\n3c\n' },
  { write: 'm/b.txt', text: 'b\n' },
  g('m', '오른쪽 스테이징', 'add', '-A'),
  g('m', '오른쪽 커밋', 'commit', '-q', '-m', 'right'),
  g('m', '부딪는 브랜치', 'checkout', '-q', '-b', 'clash', 'main'),
  { write: 'm/v.txt', text: '1b\n2\n3\n' },
  g('m', '부딪는 스테이징', 'add', '-A'),
  g('m', '부딪는 커밋', 'commit', '-q', '-m', 'clash'),
  g('m', '떨어진 줄을 바꾼 두 브랜치를 합쳐 본다', 'merge-tree', '--write-tree', '--name-only', '--no-messages', 'left', 'right'),
  g('m', '같은 줄을 바꾼 두 브랜치를 합쳐 본다', 'merge-tree', '--write-tree', '--name-only', '--no-messages', 'left', 'clash'),
  g('m', '이미 담은 쪽을 합쳐 본다', 'merge-tree', '--write-tree', '--name-only', '--no-messages', 'left', 'main'),
  g('m', '두 커밋 사이에 바뀐 파일', 'diff', '--name-only', '--no-renames', 'main', 'right'),
  g('m', '바뀐 것 없는 두 커밋', 'diff', '--name-only', '--no-renames', 'main', 'main'),
  g('.', '받을 저장소', 'clone', '-q', '<root>/m.git', 'm2'),
  g('m', '왼쪽을 main 으로 올린다', 'push', '-q', 'origin', 'left:refs/heads/main'),
  g('m2', '앞으로 당겨 받는다', 'pull', '-q', 'origin', 'main'),
  g('m2', '받은 뒤 끝 커밋', 'log', '-1', '--format=%s'),
  g('m2', '받은 파일', 'show', 'HEAD:v.txt'),
  g('m2', '받을 것이 없다', 'pull', '-q', 'origin', 'main'),
  g('.', '파일 이름 목록을 볼 저장소', 'init', '-q', '-b', 'main', 'l'),
  { write: 'l/same.txt', text: 'base\n' },
  g('l', '첫 파일', 'add', '-A'),
  g('l', '첫 커밋', 'commit', '-q', '-m', 'base'),
  g('l', '갈래 브랜치', 'checkout', '-q', '-b', 'side'),
  { write: 'l/same.txt', text: 'side\n' },
  { write: 'l/dir/a.txt', text: 'a\n' },
  { write: 'l/dir/sub/b.txt', text: 'b\n' },
  g('l', '갈래 파일', 'add', '-A'),
  g('l', '갈래 커밋', 'commit', '-q', '-m', 'side'),
  g('l', '부모가 하나인 커밋', 'rev-list', '--parents', '-n', '1', 'side'),
  g('l', '커밋의 모든 파일 이름', 'ls-tree', '-r', '--name-only', 'side'),
  g('l', '폴더 아래 파일 이름', 'ls-tree', '-r', '--name-only', 'side', '--', 'dir'),
  g('l', '없는 폴더 아래 파일 이름', 'ls-tree', '-r', '--name-only', 'side', '--', 'none'),
  gErr('l', '모르는 커밋의 파일 이름', 'ls-tree', '-r', '--name-only', 'nope', '--', 'dir'),
  g('l', '두 커밋 사이에 바뀐 이름(NUL)', 'diff', '--name-only', '--no-renames', '-z', 'main', 'side'),
  g('.', '날짜를 고정할 저장소', 'init', '-q', '-b', 'main', 'e'),
  { ...g('e', '커밋 시각을 고정한 커밋', 'commit', '-q', '--allow-empty', '-m', 'dated'), env: { GIT_COMMITTER_DATE: '1700000000 +0000', GIT_AUTHOR_DATE: '1700000000 +0000' } },
  g('e', '다른 브랜치의 워크트리', 'worktree', 'add', '-q', '-b', 'side', '<root>/e-side'),
  g('e', '빈 브랜치', 'branch', 'idle'),
  g('e', '브랜치의 커밋 시각과 워크트리 자리', 'for-each-ref', '--format=%(refname:short)|%(committerdate:unix)|%(worktreepath)', 'refs/heads/'),
  g('e', '커밋 시각', 'log', '-1', '--format=%ct', 'main'),
  g('e', '원격 추적 브랜치를 직접 만든다', 'update-ref', 'refs/remotes/origin/main', 'HEAD'),
  g('e', '만든 원격 추적 브랜치', 'rev-parse', 'refs/remotes/origin/main'),
  gErr('e', '없는 원격 추적 브랜치로 HEAD 를 둔다', 'remote', 'set-head', 'origin', 'none'),
  g('e', '원격 HEAD 를 둔다', 'remote', 'set-head', 'origin', 'main'),
  g('e', '원격 HEAD 를 읽는다', 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'),
  g('e', '원격 HEAD 를 다시 쓴다', 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/side'),
  g('e', '다시 쓴 원격 HEAD 짧은 이름', 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
  gErr('e', '기호 참조가 아닌 이름을 조용히 읽는다', 'symbolic-ref', '-q', 'refs/heads/main'),
  g('e', '원격 추적 브랜치를 지운다', 'update-ref', '-d', 'refs/remotes/origin/main'),
  gErr('e', '지운 원격 추적 브랜치', 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'),
  g('e', '비어 있는 stash 목록', 'stash', 'list', '--format=%gs'),
  g('e', 'HEAD 에 포함된 브랜치를 안전하게 지운다', 'branch', '-d', 'idle'),
  g('e-side', '앞선 커밋', 'commit', '-q', '--allow-empty', '-m', 'ahead'),
  g('e', '앞선 브랜치를 가리키는 다른 이름', 'branch', 'ahead', 'side'),
  gErr('e', 'HEAD 에 포함되지 않은 브랜치는 안전하게 지우지 못한다', 'branch', '-d', 'ahead'),
  gErr('e', '워크트리가 쓰는 브랜치는 안전하게도 지우지 못한다', 'branch', '-d', 'side'),
  // harness-cleanup 검사 스크립트가 부르는 꼴
  g('.', '하네스 검사용 저장소', 'init', '-q', '-b', 'main', 'h'),
  { write: 'h/.gitignore', text: '# 무시\nsecret.txt\n*.log\n' },
  { write: 'h/a.md', text: '# 가\n' },
  { write: 'h/sub/b.md', text: '## 옛 절\n\n본문\n끝\n' },
  { write: 'h/secret.txt', text: 's\n' },
  { write: 'h/x.log', text: 'l\n' },
  g('h', '무시하지 않은 파일을 스테이징', 'add', '-A'),
  g('h', '기준 커밋', 'commit', '-q', '-m', 'base'),
  { write: 'h/new.md', text: '새 파일\n' },
  { write: 'h/empty/keep.txt', text: '' },
  g('h', '색인의 파일 목록(NUL)', 'ls-files', '-z'),
  g('h', '색인과 무시하지 않은 새 파일(NUL)', 'ls-files', '-co', '--exclude-standard', '-z'),
  g('.', '-C 로 본 폴더 아래 색인', '-C', '<root>/h', 'ls-files', '--', 'sub'),
  g('.', '-C 로 본 추적하지 않는 폴더', '-C', '<root>/h', 'ls-files', '--', 'empty'),
  g('h', '무시한 파일과 걸린 규칙', 'check-ignore', '-v', 'secret.txt'),
  g('h', '무시하지 않은 파일의 규칙', 'check-ignore', '-v', 'open.txt'),
  gIn('.', '표준 입력의 경로 가운데 무시한 것', './secret.txt\0./a.md\0./x.log\0', '-C', '<root>/h', 'check-ignore', '-z', '--stdin'),
  gIn('.', '표준 입력에 무시한 경로가 없다', './a.md\0', '-C', '<root>/h', 'check-ignore', '-z', '--stdin'),
  g('h', '무시한 파일을 -f 로 넣는다', 'add', '-f', 'secret.txt'),
  g('h', '-f 로 넣은 파일도 색인에 있다', 'ls-files', '-z'),
  gIn('.', '색인에 넣은 파일은 무시 규칙에 걸려도 내지 않는다', './secret.txt\0./x.log\0', '-C', '<root>/h', 'check-ignore', '-z', '--stdin'),
  g('h', '커밋에 있는 파일', 'cat-file', '-e', 'HEAD:sub/b.md'),
  gErr('h', '커밋에 없는 파일', 'cat-file', '-e', 'HEAD:none.md'),
  { write: 'h/sub/b.md', text: '## 새 절\n\n본문\n끝\n' },
  g('h', '작업 트리에서 바뀐 파일', 'diff', '--quiet', 'HEAD', '--', 'sub/b.md'),
  g('h', '작업 트리에서 그대로인 파일', 'diff', '--quiet', 'HEAD', '--', 'a.md'),
  g('h', '커밋과 작업 트리의 diff', 'diff', '-U0', 'HEAD', '--', 'sub/b.md'),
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
        rmSync(join(root, step.rm), { recursive: true })
        return step
      }
      const done = spawnSync('git', expandArgs(step.git, root), { cwd: join(root, step.cwd), env: { ...env, ...step.env }, encoding: 'utf8', input: step.input })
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
