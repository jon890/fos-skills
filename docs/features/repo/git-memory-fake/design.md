# 테스트의 git 메모리 가짜 기술 설계

테스트가 진짜 `git` 을 띄우면 끝난 뒤에도 남은 프로세스가 CPU 를 쓰거나, 그 컴퓨터의 환경 변수가 테스트로 샐 수 있다. 그래서 테스트는 자식 프로세스를 띄우지 않기로 했다(사용자 결정 2026-12-14, [테스트에서 프로세스를 띄우지 않기](../../../contributing.md#테스트에서-프로세스를-띄우지-않기)). 가짜가 진짜와 같은지 비교하는 테스트는 예외로 진짜 `git` 을 띄운다([계약](#계약)).

이 문서는 `git` 대신 쓰는 **메모리 가짜**를 설명한다. 진짜 `git` 과 같은 인자를 받아 같은 형식의 답을 내는 TypeScript 클래스이고, 커밋과 브랜치를 메모리에만 둔다. GitHub 는 이미 같은 방식으로 바꿨다([ADR-046](../../../adr/046-github-port-boundary.md)).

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
- **git 폴더**: 디스크에는 `.git/info` 폴더(bare 면 `info`)와 연결 워크트리의 `.git` 파일, 그 파일이 가리키는 `<저장소>/.git/worktrees/<이름>` 폴더만 만든다. 경로를 실제로 읽거나 `info/exclude` 에 쓰는 코드가 그대로 돈다.
- **파일 모드**: 일반 파일(100644), 실행 파일(100755), 심볼릭 링크(120000)를 가려 기억한다. 서브모듈은 다루지 않는다.
- **id**: 커밋 id 는 형식만 진짜와 같다. 트리 id 는 진짜 git 과 같은 값이다(충돌한 `merge-tree` 는 예외).
- **원격**: `route(주소, bare 폴더)` 로 원격 주소를 가짜 안의 bare 저장소에 연결한다. 가짜가 아는 저장소의 절대 경로나 `file://` 주소도 원격으로 쓸 수 있다.

### 모르는 명령

지원하지 않는 명령이나 옵션은 종료 코드 129 와 `git-memory: 지원하지 않는다` 로 끝난다. 조용히 다른 답을 내면 테스트가 틀린 채 통과하기 때문이다.

없는 폴더에서 부르면(`-C` 포함) 진짜 git 처럼 128 로 끝난다.

### 모든 명령에 통하는 규칙

- **커밋 이름**: 브랜치, 참조, id 앞부분, `HEAD`, `FETCH_HEAD` 를 읽는다. 뒤에 `~<n>` 과 `^<n>`(n 번째 부모)을 붙일 수 있다.
- **`-c` 옵션**: 워크트리 설정과 저장소 설정보다 앞선다. 아래 표의 설정만 동작을 바꾸고 나머지는 무시한다.
- **`--literal-pathspecs`**: 맨 앞에 있으면 경로의 `*` 같은 글자를 그대로 읽는다.

| 읽는 설정 | 쓰는 곳 |
| --- | --- |
| `core.quotePath` | 경로를 내는 명령의 따옴표 표기 |
| `core.excludesFile` | 무시 규칙. 따로 둔 저장소에서는 `-c` 로 준 것만 읽는다 |
| `core.fileMode` | 꺼졌으면 디스크의 실행 권한 대신 색인의 것을 쓴다 |
| `core.hooksPath` | `rev-parse --git-path hooks` 의 답 |
| `core.attributesFile` | 패치를 낼 때 `diff` 속성이 있는지 본다 |
| `status.showUntrackedFiles` | `status` 가 새 파일을 내는 방식 |
| `status.renames`, `diff.renames` | 이름 바꿈을 찾을지. `copies` 는 129 다 |

차이를 비교하는 `diff` 와 `log` 는 그 밖의 `diff.*` 설정이 있으면 129 로 끝난다. `diff.noprefix` 와 `diff.mnemonicPrefix` 는 패치에만 걸리고, 꺼졌거나 `--src-prefix=a/ --dst-prefix=b/` 를 함께 주면 받는다.

호출 환경에 `GIT_DIR` 이 있으면 **따로 둔 저장소**로 본다. 실제 저장소를 건드리지 않고 폴더 내용의 트리 id 를 구할 때 쓰는 임시 저장소다. 그래서 `init -q`, `add -A .`, `write-tree` 만 받는다. `add` 는 `GIT_WORK_TREE` 의 파일을 모드와 함께 넣고, 무시 규칙은 `core.excludesFile` 과 폴더마다의 `.gitignore` 를 따른다.

## 지원하는 명령

제품 코드와 테스트가 실제로 부르는 방식만 받는다. 명령 목록의 원본은 `git-memory.ts` 의 `COMMANDS` 표이고, 옵션의 원본은 명령마다의 함수다. 아래에는 자주 찾는 형식과 진짜 git 과 다른 점을 적는다.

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
- `status`: `--porcelain [-z] [--untracked-files=all|normal|no]`. 색인에서 이름을 바꾼 파일은 `R` 이다. 찾는 기준은 `diff` 와 같다.
- `ls-files`: `[-z] [-c | --cached] [-o | --others --exclude-standard] [-- <경로>...]`, `--error-unmatch <경로>`
- `check-ignore`: `-q [--no-index] <경로>`, `-v <경로>`, `-z --stdin`
- `stash list`: 늘 빈 목록이다. 가짜는 stash 를 두지 않는다.

`reset --hard` 는 추적하지 않는 파일을 남긴다. `add` 는 추적하는 파일이면 무시 규칙에 맞아도 색인에 남기고, 안에 든 다른 저장소를 넣으려 하면 129 로 끝난다.

커밋 시각은 호출 환경의 `GIT_COMMITTER_DATE` 이고, 없으면 지금이다. `ls-files` 는 새 파일을 먼저, 색인의 파일을 뒤에 낸다.

무시 규칙은 폴더마다의 `.gitignore`, `info/exclude`, `core.excludesFile` 에서 읽는다. 진짜 git 처럼 `!`, `/build`, 끝의 `/`, `*`, `**`, `?`, `[ab]` 를 알고, 가까운 폴더의 규칙과 뒤 줄이 앞선다. 무시한 폴더 안의 파일은 `!` 로 되살리지 못한다.

`check-ignore` 는 색인에 있는 파일을 무시된 것으로 보지 않는다. `-q` 에 `--no-index` 를 주면 색인을 보지 않고 규칙만 본다. `-v` 는 걸린 규칙의 출처와 줄을 내고, `!` 규칙이 걸려도 낸다. `--stdin` 은 표준 입력의 경로를 읽는다.

### 차이 보기: `diff`

무엇과 무엇을 비교하는지에 따라 받는 형식이 다르다.

- **커밋과 색인**: `--cached [<rev>]`. `<rev>` 가 없으면 HEAD 다.
- **커밋과 작업 트리**: `<rev>`
- **두 커밋**: `<A> <B>`, `<A>..<B>`, `<A>...<B>`. `...` 는 갈라진 커밋(merge-base)부터 `<B>` 까지다.

출력은 `--name-only [-z]`, `--name-status [-z]`, `-U0`(패치), `--quiet` 가운데 하나를 꼭 고른다. 어느 형식에나 `--diff-filter=<대문자 종류>` 와 `-- <경로>...` 를 붙일 수 있다. 경로는 `cwd` 기준이다. 색인과 작업 트리를 비교하는 인자 없는 `diff` 는 받지 않는다.

이름 바꿈은 옵션이 없어도 찾는다. 내용의 절반 이상이 같으면 `R077` 처럼 비슷한 정도를 붙여 묶는다. `diff.renames` 로 끌 수 있고, `-M`(`--find-renames`)과 `--no-renames` 는 설정보다 앞선다. 둘을 함께 주면 뒤의 것을 따른다.

`<rev>`, `<A> <B>` 자리에는 커밋 대신 **트리 id** 도 줄 수 있다. `merge-tree` 와 `write-tree` 처럼 이 가짜가 낸 40자 id 여야 한다. `..` 과 `...` 에는 줄 수 없다.

`--no-color`, `--no-ext-diff`, `--no-textconv`, `--src-prefix=a/`, `--dst-prefix=b/` 는 사용자의 설정이 출력을 바꾸지 않게 하는 옵션이다. 가짜는 받기만 하고 출력은 같다.

패치는 글이 아닌 파일(NUL 바이트가 든 파일)을 줄 대신 `Binary files … differ` 로 낸다. `--text` 를 주면 그런 파일도 줄로 낸다. 바뀐 파일의 위 폴더에 패치를 바꾸는 `diff` 속성(`-diff`, `diff=java`, `binary`)이 있으면 129 로 끝난다. `--text` 를 주면 `diff=java` 형식만 본다.

### 이력과 내용 읽기

- `log`: `--format=<형식>` 이나 `--pretty=format:<형식>` 이 꼭 있어야 한다. 앞의 것은 커밋마다 끝에, 뒤의 것은 커밋 사이에 줄바꿈을 넣는다. 범위와 경로는 `A..B`, `--all`, `--not`, `--remotes[=<원격>]`, `-- <경로>...` 다.
- `log` 의 다른 옵션: `-1`, `-n <수>`, `--first-parent`, `--full-history`, `--reverse`, `--name-only`, `--name-status`, `-p -U0`, `-z`, `-c`, `--diff-merges=first-parent`, `--no-renames`, `[-F] --grep=<글>`, `--diff-filter`
- `show`: `<rev>:<경로>`, `:<경로>`(색인). `./` 로 시작하는 경로는 `cwd` 기준이다.
- `cat-file`: `-e <rev>^{commit}`, `-e <rev>:<경로>`, `-t <rev>[:<경로>]`. `./` 는 `show` 와 같다.
- `grep`: `-qw <낱말>`, `-l [-w] -F -e <글>... [-- <경로>...]`
- `ls-tree`: `-r --name-only <rev> [-- <경로>]`, `-r -z <rev>`, `[-z] -d [--full-tree] --name-only <rev> [--] <경로>...`
- `rev-list`: `--parents -n 1 <rev>`, `[--count] <범위>`. 범위는 `A..B`, `--not`, `--remotes` 로 적는다.
- `merge-base`: `[--is-ancestor | --all] <A> <B>`
- `cherry <upstream> [<head>]`: 같은 변경이면 `-` 다. 진짜 git 처럼 공백 차이는 보지 않는다.

`log` 의 형식은 `%s`, `%B`, `%H`, `%h`, `%P`, `%ct`, `%cs`, `%S`, `%n`, `%x00` 형식을 안다. `-z` 는 커밋과 경로를 NUL 로 끝낸다. `-p` 와는 함께 쓰지 못한다. `--diff-filter` 는 경로 아래에서 그 종류로 바뀐 커밋만 남긴다.

병합 커밋은 머리 줄만 내고 바뀐 파일은 내지 않는다. `--first-parent` 나 `--diff-merges=first-parent` 를 주면 첫 부모와의 차이를 낸다. `-c` 는 `--name-only` 와만 쓰고, 모든 부모와 다른 파일을 낸다.

`ls-tree -r -z` 는 파일마다 모드, 내용 id, 경로를 낸다. `ls-tree -d` 에 준 경로가 `/` 로 끝나면 그 바로 아래 폴더를 낸다.

### 옮기기와 합치기

- `checkout`: `-q -- <경로>...`, `-q --detach [<rev>]`, `-q -b <이름> [<rev>]`, `-qb`, `-q <브랜치나 rev>`
- `merge`: `-q [--no-ff | --ff-only] [-m <메시지>] <rev>`. 같은 파일을 양쪽이 바꿔도 줄 단위로 합친다. 충돌하면 129 다.
- `pull`: `-q [--ff-only] <원격> <브랜치>`. 빨리 감기만 한다.
- `merge-tree`: `--write-tree --name-only --no-messages [--merge-base=<커밋>] <A> <B>`
- `commit-tree <트리> -p <rev> -m <메시지>`

`checkout -- <경로>` 는 색인의 내용으로 작업 파일을 되돌린다. 커밋이 없는 저장소의 `checkout -b` 는 HEAD 의 이름만 바꾼다.

`checkout`, `merge`, `pull` 은 추적하지 않는 파일과 고친 내용을 남긴다. 그것을 덮어쓰게 되면 진짜 git 처럼 거절한다.

`merge` 와 `merge-tree` 는 줄 단위로 합친다. 겹치거나 바로 붙은 줄을 양쪽이 다르게 바꾸면 충돌이다. 한쪽이 이름을 바꾼 파일은 내용의 절반 이상이 같으면 다른 쪽의 수정을 새 경로에 합친다. 이력이 이어지지 않은 두 커밋은 128 로 거절한다.

답을 하나로 정할 수 없거나 흉내 내지 않는 합치기는 129 로 끝난다.

- 되풀이되는 줄을 맞추는 방법에 따라 결과가 달라지는 파일. 진짜 git 도 버전마다 답이 다르다.
- 갈라진 커밋이 여럿이고 그 내용이 서로 다른 이력
- 한쪽이 폴더째 옮긴 자리에 다른 쪽이 파일을 더한 것
- 한쪽의 파일 자리에 다른 쪽이 폴더를 만든 것

`merge-tree` 가 충돌 때 내는 트리 id 는 진짜 git 과 값이 다르다.

충돌을 풀며 합치는 흐름은 가짜가 하지 않는다. 그 테스트는 [`conflict-git.ts`](../../../../skills/orch/tests/helpers/conflict-git.ts) 가 이 가짜를 감싸 흉내 낸다.

### 원격

- `ls-remote`: `[--heads] <원격> [<참조>]`, `--symref <원격> HEAD`. 참조를 주지 않으면 진짜 git 처럼 `HEAD` 줄도 낸다(`--heads` 면 뺀다). 원격을 경로로 주면 저장소 밖에서도 읽는다.
- `push`: `-q [-u] <원격> <src>[:<dst>]`, 인자 없는 `-q`, `-q <원격> --delete <브랜치>...`, `:<브랜치>`, `--force`, `--force-with-lease=<참조>[:<값>]`
- `fetch`: `-q [--prune] [--depth <n>] <원격> [<브랜치나 커밋>[:<로컬 브랜치>]]`, `--all -q`

`push` 는 원격이 앞서 있으면 거절한다. 인자가 없으면 upstream 으로 보낸다.

`--force-with-lease` 는 원격의 참조가 `<값>` 과 같을 때만 덮어쓰거나 지운다. `<값>` 을 적지 않으면 원격 추적 브랜치의 값과 비교한다. 빈 값이나 0 이 40개인 값은 원격에 그 참조가 없어야 한다는 뜻이다.

`fetch` 는 원격 추적 브랜치를 고친다. 브랜치나 커밋을 줬을 때만 `FETCH_HEAD` 도 고친다.

주지 않고 모든 브랜치를 받으면 없던 `refs/remotes/<원격>/HEAD` 를 원격 HEAD 로 만든다. 진짜 git 은 2.48 부터 이렇게 한다.

## 계약

가짜가 진짜와 같은지는 두 가지로 본다.

**계약 기록**은 진짜 git 으로 한 번 돌린 명령과 그 답을 [`git-memory-contract.json`](../../../../modules/testkit/tests/git-memory-contract.json) 에 저장해 두고, [`git-memory.spec.ts`](../../../../modules/testkit/tests/git-memory.spec.ts) 가 같은 명령을 가짜에만 다시 돌려 대조한다.

**비교 시나리오**는 [`git-memory-cases.ts`](../../../../modules/testkit/tests/git-memory-cases.ts) 에 있다. [`git.spec.ts`](../../../../modules/testkit/tests/git.spec.ts) 가 설치된 진짜 git 과 가짜에 나란히 돌려 종료 코드, 출력, 파일을 비교한다. 자식 프로세스를 띄워도 되는 파일이라 여기서만 돌린다.

명령을 더할 때의 순서는 이렇다.

1. 가짜의 `COMMANDS` 표에 명령을 더하고, 이 문서의 해당 묶음에 형식을 적는다.
2. 기록 스크립트 [`record-git-contract.ts`](../../../../scripts/test-runner/record-git-contract.ts) 의 단계에 같은 명령을 더하고 다시 기록한다. 커밋 시각처럼 환경 변수가 필요하면 단계의 `env` 에 적는다. 기록과 대조에 같은 값이 쓰인다.
3. 파일과 색인의 상태에 따라 답이 갈리는 동작이면 비교 시나리오에도 더한다.
4. 복사본을 맞춘다(아래 "내보내는 스킬의 복사본").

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
