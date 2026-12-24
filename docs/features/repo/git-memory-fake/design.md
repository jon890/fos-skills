# 테스트의 git 메모리 가짜 기술 설계

테스트는 자식 프로세스를 띄우지 않는다(사용자 결정 2026-12-14, [기여 안내](../../../contributing.md)의 "테스트에서 프로세스를 띄우지 않기").
GitHub 는 포트와 메모리 모델로 바꿨다([ADR-046](../../../adr/046-github-port-boundary.md)). 이 문서는 git 을 같은 방식으로 바꾸는 자리와 가짜의 범위를 정한다.
사용자가 정할 동작이 없는 기술 결정이라 스펙은 두지 않는다.

## 끼우는 자리

새 git 포트는 두지 않는다. 제품 코드의 git 호출은 이미 argv 를 받는 실행 함수를 거치므로, 가짜는 그 자리에 argv 를 받는 함수로 들어간다.

| 제품 코드 | git 을 부르는 길 | 테스트가 끼우는 법 |
| --- | --- | --- |
| orch 명령과 lib | `lib/git.ts` 의 `git()` 이나 `run(['git', ...])`. 둘 다 `lib/proc.ts` 의 `run` 이다 | `withRun`, `withRunAsync` |
| 두 맥 경계 판정 | `multi-mac-policy.ts` 의 `probe` | `withProbe` |
| 보드 위치 찾기(`modules/work-board/path.ts` 의 `boardRoot`) | `modules/kit/git-exec.ts` 의 `gitExec` | `withGitExec` |
| 비공개 낱말 검사(`lib/private-words.ts`) | 같은 파일 안의 `gitExec` | `withGitExec` |

- 보드 위치 찾기와 비공개 낱말 검사는 `proc.ts` 를 쓰지 않는다. 훅과 work-board 확장이 불러오는 모듈이라, `proc.ts` 가 함께 부르는 `bundle.ts` 의 설치본 경고가 출력에 섞일 수 있어서다.
- 비공개 낱말 검사는 git 훅이 사본 한 파일로 부르므로 다른 모듈을 불러오지 못한다. 그래서 `git-exec.ts` 와 같은 열쇠(`Symbol.for('fos-skills.git-exec')`)로 globalThis 의 같은 자리를 읽는다. 열쇠를 바꾸면 두 파일을 함께 바꾼다.
- 인계 명령이 `spawnSync('git', ['log', ...])` 로 직접 띄우던 한 자리는 `lib/git.ts` 의 `git()` 으로 옮겼다. 인자와 출력 한도는 그대로다.

## 가짜의 모델

`modules/testkit/git-memory.ts` 의 `MemoryGit` 이다. `run(args, { cwd })` 가 git 뒤의 인자를 받아 `{ code, stdout, stderr }` 를 낸다.

- 커밋, 참조, 원격, 워크트리 목록, 색인, 저장소 설정(upstream 같은 것), 워크트리마다의 HEAD reflog 는 메모리에 둔다. 커밋 id 는 꼴만 실제와 같고, 트리 id(`<rev>^{tree}`)는 실제 git 과 같은 값이다.
- 작업 파일은 디스크의 실제 파일이다. `status` 와 `add` 는 디스크를 읽고, `worktree add` 는 커밋의 파일을 디스크에 쓴다. 테스트가 `writeFileSync` 로 만든 변경을 그대로 본다.
- 디스크에는 `.git/info/exclude`(bare 면 `info/exclude`)와 연결 워크트리의 `.git` 파일만 만든다. 경로를 realpath 로 읽거나 exclude 에 쓰는 코드가 그대로 돈다.
- 원격 주소는 `route(주소, bare 폴더)` 로 가짜 안의 bare 저장소로 연결한다. 예전 테스트의 가짜 ssh(`GIT_SSH_COMMAND`)가 하던 일이다.
- 지원하지 않는 명령이나 옵션은 종료 코드 129 와 `git-memory: 지원하지 않는다` 로 끝난다. 조용히 다른 답을 내지 않는다.

지원하는 명령은 넘기기와 중계 흐름, 정리 도구(cleanup sweep, remove-worktree), 상주 루프의 틱, 다른 세션 PR 연결(board-follow), doctor, plan 과 implementation 의 검사기가 부르는 꼴이다. 목록의 원본은 그 파일의 `COMMANDS` 표다.
없는 폴더에서 부르면(`-C` 포함) 실제 git 처럼 128 로 끝난다. 앞에 둔 `--literal-pathspecs` 는 떼고 읽는다.
커밋 이름은 브랜치, 참조, id 앞부분, `HEAD`, `FETCH_HEAD` 와 그 뒤의 `~<n>`, `^<n>`(n 번째 부모)을 읽는다.
`-c core.quotePath=false`(`off` 도 같다)는 `--name-status` 의 경로 표기에, `-c core.excludesFile=<파일>` 은 따로 둔 저장소의 `add` 에 쓴다. 다른 `-c` 는 읽지 않는다.
호출 env 에 `GIT_DIR` 이 있으면 따로 둔 저장소로 보고 `init -q`, `add -A .`(`GIT_WORK_TREE` 의 파일, 무시 규칙은 excludesFile 과 맨 위 `.gitignore`), `write-tree` 만 받는다. 디렉터리 내용의 트리 id 를 셀 때 쓰는 꼴이다. 파일은 모두 100644 로 본다.

| 명령 | 지원하는 꼴 |
| --- | --- |
| `init` | `-q`, `--bare`, `-b <이름>`, 폴더 |
| `remote` | `add`, `get-url`, `set-url` |
| `rev-parse` | `--verify --quiet <rev>`(`<rev>:<경로>` 면 파일의 내용 id 나 폴더의 트리 id), `--is-shallow-repository`, `--short`, `--show-toplevel`, `--is-inside-work-tree`, `--git-dir`, `--absolute-git-dir`, `--git-common-dir`, `--git-path`, `--path-format=absolute`, `--abbrev-ref HEAD`, `<rev>`, `<rev>^{tree}` |
| `commit` | `-q`, `-m`, `-a`(추적 파일의 수정과 삭제를 먼저 스테이징), `--allow-empty`, `--no-verify`. 짧은 옵션은 묶어 써도 된다(`-qam <메시지>`). 커밋 시각은 호출 env 의 `GIT_COMMITTER_DATE`, 없으면 지금이다 |
| `add`, `reset`, `mv`, `rm` | `add -A`, `add [-f] <경로>...`(`-f` 는 무시 규칙에 걸린 파일도 넣는다, 폴더와 `.` 면 그 아래 파일), `reset -q`, `reset -q --hard [<rev>]`, `reset -q -- <경로>...`, `mv <원래> <새 경로>`, `rm [-r] [-q] <경로>...` |
| `branch` | `<이름> [<rev>]`, `--remotes --contains <rev>`, `-q --track <이름> <rev>`, `--show-current`, `-D <이름>...`, `-m [<옛 이름>] <새 이름>`, `--unset-upstream [<이름>]`. 원격 추적 브랜치에서 만들면 그것을 따라간다 |
| `checkout`, `merge` | `checkout -q -- <경로>...`(색인 내용으로 작업 파일을 되돌린다), `checkout -q --detach [<rev>]`, `checkout -q -b <이름> [<rev>]`(커밋 없는 저장소에서는 HEAD 이름만 바꾼다), `-qb`, `checkout -q <브랜치나 rev>`, `merge -q [--no-ff \| --ff-only] [-m <메시지>] <rev>`(같은 파일을 양쪽이 바꾸면 다루지 않는다), `pull -q <원격> <브랜치>`(빨리 감기만) |
| `config` | `--get <열쇠>`, `--local`, `--type=bool`, `--worktree`, `--unset <열쇠>`, `[--replace-all] <열쇠> <값>`. `--worktree` 는 extensions.worktreeConfig 가 켜졌으면 그 워크트리의 설정이고, 꺼졌는데 워크트리가 여럿이면 실제 git 처럼 거절한다 |
| `for-each-ref` | `--format=`(`%(refname)`, `%(refname:short)`, `%(upstream)`, `%(upstream:short)`, `%(upstream:track)`, `%(objectname)`, `%(symref)`, `%00`), `--contains <rev>`, 참조 앞부분 |
| `rev-list`, `merge-base`, `cherry` | `rev-list --parents -n 1 <rev>`, `rev-list [--count] <범위>`(`A..B`, `--not`, `--remotes`), `merge-base [--is-ancestor] <A> <B>`, `cherry <upstream> [<head>]`(같은 변경이면 `-`. 실제 git 처럼 공백 차이는 보지 않는다) |
| `reflog`, `show-ref`, `symbolic-ref` | `reflog show --format=%gs HEAD`, `show-ref --verify --quiet <참조>`, `symbolic-ref --short <참조>` |
| `clone`, `commit-tree` | `clone -q [-b <브랜치>] [--depth <n>] <원격> <폴더>`(원격은 경로나 `file://` 주소, `--depth` 는 shallow), `commit-tree <트리> -p <rev> -m <메시지>` |
| `status`, `ls-files` | `status --porcelain`, `status --porcelain -z [--untracked-files=all]`(색인의 같은 내용 이름 바꿈은 `R`), `ls-files [-z] [-c \| --cached] [-o \| --others --exclude-standard] [-- <경로>...]`(새 파일을 먼저, 색인을 뒤에 낸다), `ls-files --error-unmatch <경로>` |
| `diff` | `--cached` 의 `--name-only -z`, `--name-status -z --find-renames`, `-U0` 패치, `--diff-filter`, 두 커밋 사이의 `--name-only` 와 `--name-status`(`[--no-renames] <A> <B>`. `merge-tree` 가 낸 트리 id 도 받는다), `--name-status -z [--no-renames \| -M]`(`<A>...<B>` 는 merge-base 부터, 이름 바꿈은 내용이 같은 것만 `R100`), 두 커밋 사이 경로의 `-U0 <A> <B> -- <경로>...`, 커밋과 작업 트리 사이의 `[--quiet \| -U0] <rev> -- <경로>...` 와 `--name-only [--no-renames] [--diff-filter=X] [-z] <rev>` |
| `merge-tree` | `--write-tree --name-only --no-messages [--merge-base=<커밋>] <A> <B>`. 줄 단위 세 갈래 합치기로, 겹치거나 관련된 줄을 양쪽이 다르게 바꾸면 충돌이다. 한쪽이 이름을 바꾼 파일(절반 넘게 같은 내용)은 다른 쪽의 수정을 새 경로에 합친다. 폴더째 옮긴 곳에 다른 쪽이 더한 파일은 다루지 않는다. 충돌 때 트리 id 는 실제 git 과 값이 다르다 |
| `log` | `--format=`(`%s`, `%B`, `%H`, `%h`, `%P`, `%ct`, `%cs`, `%S`, `%x00` 꼴), `-1`, `-n <수>`, `--all`, `--full-history`, `--first-parent`, `--reverse`, `--name-only [-z]`, `--name-status`(병합 커밋은 내지 않는다), `-p -U0`, `--not`, `--remotes[=<원격>]`, `-F --grep=<글>`, `A..B`, `-- <경로>...`(그 아래에서 `--diff-filter` 종류로 바뀐 커밋만) |
| `show`, `cat-file` | `show <rev>:<경로>`, `show :<경로>`(색인), `cat-file -e <rev>^{commit}`, `cat-file -e <rev>:<경로>`. `./` 로 시작하는 경로는 cwd 기준이다 |
| `grep`, `ls-tree` | `grep -qw <낱말>`, `grep -l [-w] -F -e <글>... [-- <경로>...]`, `ls-tree -r --name-only <rev> [-- <경로>]`, `ls-tree -r -z <rev>`(모드는 모두 100644), `ls-tree [-z] -d [--full-tree] --name-only <rev> [--] <경로>...`(`/` 로 끝나면 바로 아래 폴더) |
| `check-ignore` | `-q [--no-index] <경로>`, `-v <경로>`(걸린 규칙의 출처와 줄), `-z --stdin`(표준 입력의 경로). `.gitignore` 와 `info/exclude` 의 `*` 와 끝 `/` 만 읽는다. `-v` 와 `--stdin` 은 색인에 있는 파일을 무시하지 않는다 |
| `ls-remote`, `push`, `fetch` | `ls-remote [--heads] <원격> [<참조>]`, `ls-remote --symref <원격> HEAD`, `push -q [-u] [--force-with-lease=<참조>:<값>] <원격> <src>[:<dst>]`(앞서간 원격은 거절), 인자 없는 `push -q`(upstream 으로), `push -q <원격> --delete <브랜치>...`와 `:<브랜치>`, `fetch -q [--prune] [--depth <n>] <원격> [<브랜치나 커밋>[:<로컬 브랜치>]]`(FETCH_HEAD 와 원격 추적 브랜치), `fetch --all -q`. 모든 브랜치를 받으면 없던 `refs/remotes/<원격>/HEAD` 를 원격 HEAD 로 만든다(git 2.48 부터의 기본). `ls-remote` 는 원격을 경로로 주면 저장소 밖에서도 읽는다 |
| `worktree` | `add -q [-b <브랜치> \| --detach] [--no-track] <폴더> [<rev>]`, `list [--porcelain [-z]]`(사라진 폴더는 prunable), `remove [--force] <폴더>`, `prune [-v] [-n]` |

## 계약

- 기대값은 `scripts/test-runner/record-git-contract.ts` 가 실제 git 으로 한 번 기록한 `modules/testkit/tests/git-memory-contract.json` 이다. 임시 폴더와 커밋 id 는 정규화한다. 단계에 env 를 두면(커밋 시각) 기록과 대조에 같은 값을 준다.
- `modules/testkit/tests/git-memory.spec.ts` 가 그 기록을 가짜에만 다시 돌린다. 테스트는 실제 git 을 띄우지 않는다.
- 가짜가 지원하는 명령이 기록에 한 번도 없으면 그 테스트가 실패한다. 명령을 더하면 기록 스크립트의 단계에도 더하고 다시 기록한다.
- git 이 바뀌어 기록과 달라졌는지는 기록 스크립트의 `--check` 로 본다.

## 첫 적용: 넘기기와 중계 테스트

`tests/helpers/handoff-world.ts` 와 `relay-world.ts` 가 두 맥의 환경으로 명령의 `main` 과 lib 함수를 같은 프로세스에서 부른다.

- git 은 `MemoryGit`, GitHub 는 상태 파일 모델, orca 는 `handoff-fake-orca.ts` 의 `fakeOrca` 와 `send-orca-fake.ts` 의 `answer` 다. `ps` 는 이 프로세스만 살아 있는 것으로 답한다.
- 세계가 모르는 명령은 예외로 알린다. 새 외부 명령을 부르는 코드가 들어오면 테스트가 바로 깨진다.
- 맥마다 환경 변수와 작업 폴더를 바꾸므로 한 파일 안의 테스트를 동시에 돌리지 않는다.

## 내보내는 스킬의 복사본

plan 과 implementation 은 팀으로 내보내는 스킬이라 테스트도 스킬 폴더 밖을 import 하지 못한다(node-runtime 설계의 "공통 testkit" 절).
두 스킬은 `scripts/kit/git-memory.ts` 에 복사본을 두고, `scripts/repo-checks/sync-kit.ts` 가 원본과 바이트까지 같은지 본다(코디네이터 결정 2026-12-14).
원본을 고치면 `node scripts/repo-checks/sync-kit.ts` 로 복사본을 맞춘다. plan 테스트는 `tests/helpers.ts` 가, implementation 은 `tests/plan-precheck.spec.ts` 가 끼운다.

## 남은 일

다른 묶음이 이 가짜를 쓰려면 그 흐름이 부르는 명령을 표와 계약에 더한다. 정리 도구 테스트(`tests/fixtures/cleanup-sweep.ts`, `remove-worktree.spec.ts`)는 이 가짜로 옮겼다.
상주 루프의 틱 테스트(`tests/helpers/loop-tick.ts` 를 쓰는 멈춤 확인, 단계 알림, 최신화)도 이 가짜로 옮겼다.
지금 `modules/testkit/git.ts` 를 쓰는 머지 큐 테스트는 `merge-tree` 를 이제 쓸 수 있다. 실제 합치기(충돌 해결이 필요한 `merge`)는 아직 다루지 않는다.
