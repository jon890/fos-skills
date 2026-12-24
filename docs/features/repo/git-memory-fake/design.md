# 테스트의 git 메모리 가짜 기술 설계

테스트가 진짜 `git` 을 띄우면 끝난 뒤에도 남은 프로세스가 CPU 를 쓰거나, 그 컴퓨터의 환경 변수가 테스트로 샐 수 있다. 그래서 테스트는 자식 프로세스를 띄우지 않기로 했다(사용자 결정 2026-12-14, [테스트에서 프로세스를 띄우지 않기](../../../contributing.md#테스트에서-프로세스를-띄우지-않기)).

이 문서는 `git` 대신 쓰는 **메모리 가짜**를 설명한다. 진짜 `git` 과 같은 인자를 받아 같은 꼴의 답을 내는 TypeScript 클래스이고, 커밋과 브랜치를 메모리에만 둔다. GitHub 는 이미 같은 방식으로 바꿨다([ADR-046](../../../adr/046-github-port-boundary.md)).

읽는 사람은 둘이다. 테스트에 가짜를 끼우려는 사람은 "끼우는 자리" 를, 가짜가 모르는 명령을 만난 사람은 "지원하는 명령" 과 "계약" 을 본다. 사용자가 정할 동작이 없는 기술 결정이라 스펙은 두지 않는다.

## 끼우는 자리

git 을 위한 새 인터페이스는 만들지 않는다. 제품 코드는 git 을 부를 때 이미 인자 배열을 받는 실행 함수를 거친다. 테스트는 그 함수를 가짜로 바꾼다.

| 제품 코드 | git 을 부르는 길 | 테스트가 끼우는 법 |
| --- | --- | --- |
| orch 명령과 `lib/` | `lib/git.ts` 의 `git()` 이나 `run(['git', ...])`. 둘 다 `lib/proc.ts` 의 `run` 이다 | `withRun`, `withRunAsync` |
| 두 맥 경계 판정 | `multi-mac-policy.ts` 의 `probe` | `withProbe` |
| 보드 위치 찾기 | `modules/kit/git-exec.ts` 의 `gitExec` | `withGitExec` |
| 비공개 낱말 검사 | `lib/private-words.ts` 안의 `gitExec` | `withGitExec` |

"두 맥 경계 판정" 은 다른 맥의 세션으로 보내는 orca 명령을 허용할지 보는 코드다. orca 는 에이전트 세션이 도는 터미널 앱이다. "보드" 는 세션과 작업을 한 화면에 보이는 현황판이고, `modules/work-board/path.ts` 의 `boardRoot` 가 그 파일의 위치를 찾는다.

보드 위치 찾기와 비공개 낱말 검사는 orch 의 `proc.ts` 를 쓰지 않는다. 이 둘은 훅과 보드 확장도 불러온다. `proc.ts` 를 쓰면 함께 불리는 `bundle.ts` 의 설치본 경고가 출력에 섞일 수 있다.

비공개 낱말 검사는 git 훅이 파일 하나만 복사해 부르므로 다른 모듈을 불러오지 못한다. 그래서 `git-exec.ts` 와 같은 열쇠(`Symbol.for('fos-skills.git-exec')`)로 전역 객체에 둔 실행 함수를 읽는다. 열쇠를 바꾸면 두 파일을 함께 바꾼다.

## 가짜의 모델

가짜는 [`modules/testkit/git-memory.ts`](../../../../modules/testkit/git-memory.ts) 의 `MemoryGit` 이다. `run(args, { cwd })` 가 `git` 뒤의 인자를 받아 `{ code, stdout, stderr }` 를 낸다.

- **메모리에 두는 것**: 커밋, 브랜치와 태그 같은 참조, 원격, 워크트리 목록, 색인(스테이징), 저장소 설정, 워크트리마다의 HEAD 기록.
- **디스크에 두는 것**: 작업 파일은 진짜 파일이다. `status` 와 `add` 는 디스크를 읽고 `worktree add` 는 커밋의 파일을 디스크에 쓴다. 테스트가 `writeFileSync` 로 만든 변경을 그대로 본다.
- **git 폴더**: 디스크에는 `.git/info` 폴더(bare 면 `info`)와 연결 워크트리의 `.git` 파일, 그 파일이 가리키는 폴더만 만든다. 경로를 실제로 읽거나 `info/exclude` 에 쓰는 코드가 그대로 돈다.
- **id**: 커밋 id 는 꼴만 진짜와 같다. 트리 id 는 진짜 git 과 같은 값이다(충돌한 `merge-tree` 는 예외). 단 모든 파일을 실행 권한 없는 파일(100644)로 본다.
- **원격**: `route(주소, bare 폴더)` 로 원격 주소를 가짜 안의 bare 저장소에 연결한다. 가짜가 아는 저장소의 절대 경로나 `file://` 주소도 원격으로 쓸 수 있다.

### 모르는 명령

지원하지 않는 명령이나 옵션은 종료 코드 129 와 `git-memory: 지원하지 않는다` 로 끝난다. 조용히 다른 답을 내면 테스트가 틀린 채 통과하기 때문이다.

없는 폴더에서 부르면(`-C` 포함) 진짜 git 처럼 128 로 끝난다.

### 모든 명령에 통하는 규칙

- **커밋 이름**: 브랜치, 참조, id 앞부분, `HEAD`, `FETCH_HEAD` 를 읽는다. 뒤에 `~<n>` 과 `^<n>`(n 번째 부모)을 붙일 수 있다.
- **`-c` 옵션**: 둘만 읽고 나머지는 무시한다. `core.quotePath=false`(`off` 도 같다)는 `--name-status` 의 경로 표기에, `core.excludesFile=<파일>` 은 아래의 따로 둔 저장소에 쓴다.
- **`--literal-pathspecs`**: 맨 앞에 있으면 떼고 읽는다.

호출 환경에 `GIT_DIR` 이 있으면 **따로 둔 저장소**로 본다. 실제 저장소를 건드리지 않고 폴더 내용의 트리 id 를 구할 때 쓰는 임시 저장소다. 그래서 `init -q`, `add -A .`, `write-tree` 만 받는다. `add` 는 `GIT_WORK_TREE` 의 파일을 넣고, 무시 규칙은 `core.excludesFile` 과 맨 위 `.gitignore` 를 따른다.

## 지원하는 명령

제품 코드와 테스트가 실제로 부르는 꼴만 받는다. 명령 목록의 원본은 `git-memory.ts` 의 `COMMANDS` 표이고, 옵션의 원본은 명령마다의 함수다. 아래에는 자주 찾는 꼴과 진짜 git 과 다른 점을 적는다.

### 저장소와 설정

- `init`: `-q`, `--bare`, `-b <이름>`, 폴더
- `clone`: `-q [-b <브랜치>] [--depth <n>] <원격> <폴더>`. `--depth` 를 주면 그만큼만 받은 저장소(shallow)가 된다.
- `remote`: 목록, `add`, `get-url`, `set-url`, `set-head <원격> <브랜치>`
- `config`: `--get <열쇠>`, `--local`, `--type=bool`, `--worktree`, `--unset <열쇠>`, `[--replace-all] <열쇠> <값>`
- `worktree`: `add -q [-b <브랜치> | --detach] [--no-track] <폴더> [<rev>]`, `list [--porcelain [-z]]`, `remove [--force] <폴더>`, `prune [-v] [-n]`

`config --worktree` 는 `extensions.worktreeConfig` 가 켜졌으면 그 워크트리의 설정이다. 꺼졌는데 워크트리가 여럿이면 진짜 git 처럼 거절한다. `worktree list` 는 폴더가 사라진 워크트리를 `prunable` 로 보인다.

### 이름과 참조

- `rev-parse`: `--verify --quiet <rev>`, `<rev>`, `<rev>^{tree}`, `--short <rev>`, `--abbrev-ref HEAD`, `@{u}`
- `rev-parse` 의 위치 묻기: `--show-toplevel`, `--git-dir`, `--absolute-git-dir`, `--git-common-dir`, `--git-path`, `--path-format=absolute`, `--is-inside-work-tree`, `--is-shallow-repository`
- `branch`: `<이름> [<rev>]`, `-q --track <이름> <rev>`, `--remotes --contains <rev>`, `--show-current`, `-d <이름>...`, `-D <이름>...`, `-m [<옛 이름>] <새 이름>`, `--unset-upstream [<이름>]`
- `for-each-ref`: `--format=`, `--contains <rev>`, 참조 앞부분
- `symbolic-ref`: `--short <참조>`, `-q <참조>`, `<이름> <대상>`
- `update-ref`: `<참조> <커밋>`, `-d <참조>`
- `show-ref --verify --quiet <참조>`, `reflog show --format=%gs HEAD`, `check-ref-format --branch <이름>`

`rev-parse --verify` 에 `<rev>:<경로>` 를 주면 파일의 내용 id 나 폴더의 트리 id 를 낸다. 원격 추적 브랜치에서 만든 브랜치는 그것을 따라간다.

`for-each-ref` 의 형식은 `refname`, `refname:short`, `upstream`, `upstream:short`, `upstream:track`, `objectname`, `objectname:short`, `objecttype`, `symref`, `committerdate:unix`, `worktreepath` 와 `%00` 을 안다.

### 작업 파일과 색인

- `add`: `-A`, `[-f] <경로>...`. 폴더나 `.` 을 주면 그 아래 파일을 넣는다. `-f` 는 파일을 직접 줬을 때만 무시 규칙에 걸린 파일도 넣는다.
- `commit`: `-q`, `-m`, `-a`, `--allow-empty`, `--no-verify`. `-qam <메시지>` 처럼 묶어 써도 된다.
- `reset`: `-q`, `-q --hard [<rev>]`, `-q -- <경로>...`
- `mv <원래> <새 경로>`, `rm [-r] [-q] <경로>...`
- `status`: `--porcelain`, `--porcelain -z [--untracked-files=all]`. 색인에서 내용이 같은 이름 바꿈은 `R` 이다.
- `ls-files`: `[-z] [-c | --cached] [-o | --others --exclude-standard] [-- <경로>...]`, `--error-unmatch <경로>`
- `check-ignore`: `-q [--no-index] <경로>`, `-v <경로>`, `-z --stdin`
- `stash list`: 늘 빈 목록이다. 가짜는 stash 를 두지 않는다.

커밋 시각은 호출 환경의 `GIT_COMMITTER_DATE` 이고, 없으면 지금이다. `ls-files` 는 새 파일을 먼저, 색인의 파일을 뒤에 낸다.

`check-ignore` 는 `.gitignore` 와 `info/exclude` 에서 `*` 와 끝의 `/` 만 읽는다. `-v` 는 걸린 규칙의 출처와 줄을 내고 `--stdin` 은 표준 입력의 경로를 읽는다. `-v` 와 `--stdin` 은 색인에 있는 파일을 무시된 것으로 보지 않는다. `-q` 는 색인을 보지 않고 규칙만 본다.

### 차이 보기: `diff`

무엇과 무엇을 비교하는지에 따라 받는 꼴이 다르다.

- **HEAD 와 색인**(`--cached`): `--name-only [-z]`, `--name-status -z --find-renames`, `-U0` 패치. `--name-only` 에는 `--diff-filter` 를 줄 수 있다.
- **두 커밋의 이름 목록**: `--name-only`, `--name-status` 에 `[--no-renames] <A> <B>`. `--name-status -z` 는 `-M` 도 받는다.
- **두 커밋의 경로 패치**: `-U0 [옵션] <A> <B> -- <경로>...`
- **커밋과 작업 트리**: `[--quiet | -U0] [옵션] <rev> -- <경로>...`, `--name-only [--no-renames] [--diff-filter=X] [-z] <rev>`

이름 목록의 `<A>...<B>` 는 갈라진 커밋(merge-base)부터 `<B>` 까지다. 이름 바꿈은 내용이 똑같은 것만 `R100` 으로 묶는다.

`<A>`, `<B>` 자리에는 커밋 대신 **트리 id** 도 줄 수 있다. `merge-tree` 와 `write-tree` 처럼 이 가짜가 낸 40자 id 여야 한다.

- 받는다: `--name-only`(`-z` 를 줘도 된다), `-z` 없는 `--name-status`, 경로 패치
- 받지 않는다: `--name-status -z`, `<A>...<B>`

`[옵션]` 은 사용자의 색과 외부 비교 도구 설정이 출력을 바꾸지 않게 하는 것들이다. 가짜는 받기만 하고 출력은 같다.

| 꼴 | 받는 `[옵션]` |
| --- | --- |
| 두 커밋의 경로 패치 | `--no-renames`, `--no-color`, `--no-ext-diff`, `--no-textconv` |
| 커밋과 작업 트리 | `--text`, `--no-color`, `--no-ext-diff`, `--no-textconv` |

두 커밋의 경로 패치는 저장소 최상위 기준의 경로를 받는다. 이 꼴은 글이 아닌 파일(NUL 바이트가 든 파일)을 줄 대신 `Binary files … differ` 로 낸다. 다른 꼴은 그런 파일도 글로 본다.

### 이력과 내용 읽기

- `log`: `--format=<형식>` 이 꼭 있어야 한다. 범위와 경로는 `A..B`, `--all`, `--not`, `--remotes[=<원격>]`, `-- <경로>...` 다.
- `log` 의 다른 옵션: `-1`, `-n <수>`, `--first-parent`, `--full-history`, `--reverse`, `--name-only [-z]`, `--name-status`, `-p -U0`, `-F --grep=<글>`, `--diff-filter`
- `show`: `<rev>:<경로>`, `:<경로>`(색인). `./` 로 시작하는 경로는 `cwd` 기준이다.
- `cat-file`: `-e <rev>^{commit}`, `-e <rev>:<경로>`, `-t <rev>[:<경로>]`. `./` 는 `show` 와 같다.
- `grep`: `-qw <낱말>`, `-l [-w] -F -e <글>... [-- <경로>...]`
- `ls-tree`: `-r --name-only <rev> [-- <경로>]`, `-r -z <rev>`, `[-z] -d [--full-tree] --name-only <rev> [--] <경로>...`
- `rev-list`: `--parents -n 1 <rev>`, `[--count] <범위>`. 범위는 `A..B`, `--not`, `--remotes` 로 적는다.
- `merge-base`: `[--is-ancestor | --all] <A> <B>`
- `cherry <upstream> [<head>]`: 같은 변경이면 `-` 다. 진짜 git 처럼 공백 차이는 보지 않는다.

`log` 의 형식은 `%s`, `%B`, `%H`, `%h`, `%P`, `%ct`, `%cs`, `%S`, `%n`, `%x00` 꼴을 안다. `--name-status` 는 병합 커밋을 내지 않는다. `--diff-filter` 는 경로 아래에서 그 종류로 바뀐 커밋만 남긴다.

`ls-tree -d` 에 준 경로가 `/` 로 끝나면 그 바로 아래 폴더를 낸다.

### 옮기기와 합치기

- `checkout`: `-q -- <경로>...`, `-q --detach [<rev>]`, `-q -b <이름> [<rev>]`, `-qb`, `-q <브랜치나 rev>`
- `merge`: `-q [--no-ff | --ff-only] [-m <메시지>] <rev>`. 같은 파일을 양쪽이 바꾼 합치기는 129 다.
- `pull`: `-q [--ff-only] <원격> <브랜치>`. 빨리 감기만 한다.
- `merge-tree`: `--write-tree --name-only --no-messages [--merge-base=<커밋>] <A> <B>`
- `commit-tree <트리> -p <rev> -m <메시지>`

`checkout -- <경로>` 는 색인의 내용으로 작업 파일을 되돌린다. 커밋이 없는 저장소의 `checkout -b` 는 HEAD 의 이름만 바꾼다.

`merge-tree` 는 줄 단위로 합쳐 본다. 겹치거나 바로 붙은 줄을 양쪽이 다르게 바꾸면 충돌이다. 한쪽이 이름을 바꾼 파일은 내용의 절반 이상이 같으면 다른 쪽의 수정을 새 경로에 합친다.

`merge-tree` 가 진짜 git 과 다른 점은 셋이다.

- 폴더째 옮긴 곳에 다른 쪽이 더한 파일을 따라 옮기지 않는다.
- 이름이 바뀐 파일을 찾을 때 파일 이름이 같은 짝을 먼저 보지 않는다. 진짜 git 은 먼저 본다.
- 충돌 때의 트리 id 는 값이 다르다.

충돌을 풀며 합치는 흐름은 가짜가 하지 않는다. 그 테스트는 [`conflict-git.ts`](../../../../skills/orch/tests/helpers/conflict-git.ts) 가 이 가짜를 감싸 흉내 낸다.

### 원격

- `ls-remote`: `[--heads] <원격> [<참조>]`, `--symref <원격> HEAD`. 원격을 경로로 주면 저장소 밖에서도 읽는다.
- `push`: `-q [-u] <원격> <src>[:<dst>]`, 인자 없는 `-q`, `-q <원격> --delete <브랜치>...`, `:<브랜치>`, `--force-with-lease=<참조>:<값>`
- `fetch`: `-q [--prune] [--depth <n>] <원격> [<브랜치나 커밋>[:<로컬 브랜치>]]`, `--all -q`

`push` 는 원격이 앞서 있으면 거절한다. 인자가 없으면 upstream 으로 보낸다.

`fetch` 는 원격 추적 브랜치를 고친다. 브랜치나 커밋을 줬을 때만 `FETCH_HEAD` 도 고친다.

주지 않고 모든 브랜치를 받으면 없던 `refs/remotes/<원격>/HEAD` 를 원격 HEAD 로 만든다. 진짜 git 은 2.48 부터 이렇게 한다.

## 계약

가짜가 진짜와 같은지는 **계약 기록**으로 본다. 진짜 git 으로 한 번 돌린 명령과 그 답을 [`git-memory-contract.json`](../../../../modules/testkit/tests/git-memory-contract.json) 에 저장해 두고, [`git-memory.spec.ts`](../../../../modules/testkit/tests/git-memory.spec.ts) 가 같은 명령을 가짜에만 다시 돌려 대조한다.

명령을 더할 때의 순서는 이렇다.

1. 가짜의 `COMMANDS` 표에 명령을 더하고, 이 문서의 해당 묶음에 꼴을 적는다.
2. 기록 스크립트 [`record-git-contract.ts`](../../../../scripts/test-runner/record-git-contract.ts) 의 단계에 같은 명령을 더하고 다시 기록한다. 커밋 시각처럼 환경 변수가 필요하면 단계의 `env` 에 적는다. 기록과 대조에 같은 값이 쓰인다.
3. 복사본을 맞춘다(아래 "내보내는 스킬의 복사본").

지원하는 명령이 기록에 한 번도 없으면 테스트가 실패한다. 이 검사는 명령 이름만 본다. 옵션을 더하고 기록하지 않은 것은 잡지 못한다.

임시 폴더와 커밋 id 는 기록할 때 같은 글로 바꿔 적는다. git 이 바뀌어 기록과 달라졌는지는 기록 스크립트의 `--check` 로 본다.

## 두 맥을 흉내 내는 테스트

일을 다른 맥으로 넘기는 명령(넘기기)과 그 소식을 전하는 명령(중계)의 테스트가 이 가짜를 처음 썼다. `skills/orch/tests/helpers/` 의 `handoff-world.ts` 와 `relay-world.ts` 가 맥 두 대의 환경을 만들고, 명령을 같은 프로세스에서 부른다.

- git 은 `MemoryGit`, GitHub 는 상태 파일, orca 는 `handoff-fake-orca.ts` 와 `send-orca-fake.ts` 가 대신한다. `ps` 는 이 프로세스만 살아 있다고 답한다.
- 이 세계가 모르는 외부 명령을 부르면 테스트가 실패한다. 새 외부 명령을 부르는 코드가 들어오면 바로 드러난다.
- 맥마다 환경 변수와 작업 폴더를 바꾸므로 한 파일 안의 테스트를 동시에 돌리지 않는다.

## 내보내는 스킬의 복사본

`plan` 과 `implementation` 은 회사 팀의 플러그인으로도 내보내는 스킬이라 테스트도 자기 폴더 밖을 import 하지 못한다([공통 testkit](../node-runtime/design.md#공통-testkit)). 그래서 두 스킬은 `scripts/kit/git-memory.ts` 에 복사본을 둔다(작업을 나눠 맡기는 코디네이터 세션의 결정, 2026-12-14).

[`sync-kit.ts`](../../../../scripts/repo-checks/sync-kit.ts) 가 복사본이 원본과 바이트까지 같은지 본다. 원본을 고치면 `node scripts/repo-checks/sync-kit.ts` 로 복사본을 맞춘다.
