# 3. 지시서 쓰기

**지시 본문은 대상 저장소의 git 이 무시하는 폴더에 쓰고, `--spec` 에는 그 경로만 준다.** `--spec` 에 들어갈 한 줄은 `spec-line` 이 만든다([`launch.md`](launch.md) 의 `--spec` 절).
긴 지시는 앞부분도 중간도 잘려 도착한다.
지시서에 적지 않은 일이 빠진 채 완료로 보고되는 것을 막으려면 해야 할 일과 완료 기준을 지시서에 적는다. 후속 지시도 짧게 보내거나 새 파일로 준다.

지시서 폴더의 기본은 `<repo>/.orch/specs/` 다(`orch paths specs`). 오버레이가 다른 폴더를 정하면 그것을 따른다.

- 파일 이름은 `spec-<worktree 이름>.md` 로 한다. 공통 지시서는 `spec-common.md` 다. `orch cleanup sweep` 이 지시서 폴더(`--specs-dir`)에서 이 이름과, 지시서의 `브랜치:` 줄이 가리키는 머지된 브랜치를 보고 머지 뒤 지시서를 지운다. 후속 지시서처럼 이름이 워크트리와 달라도 `브랜치:` 줄이 있으면 지워진다. 그 줄이 없는 지시서는 이름이 워크트리 이름과 같아야 지워진다.
- 폴더는 `orch paths --ensure specs` 로 만든다. 만들면서 `.orch/` 를 로컬 전용 `.git/info/exclude` 에 더해 git 이 무시하게 한다. 다른 폴더를 쓰면 `git -C "$REPO" check-ignore -q` 로 무시되는지 본다.
- scratchpad 에 쓰지 않는다. scratchpad 는 코디네이터 세션이 다시 시작되면 정리된다. worker 는 받은 경로를 계속 읽으므로, 도중에 사라지면 읽을 곳을 잃는다.

**개별 지시서의 첫 줄은 `# <업무 목적 한 문장>` 이다.** `launch-worker` 가 이 줄을 보드 항목 제목으로 쓴다.
고르는 순서와 업무 연결 줄의 꼴은 `lib/board/board.ts` 의 `specTitle` 이 소유하고, `spec-lint` 가 제목 줄도 `보드 항목 id:` 도 없는 지시서에 `제목` 경고를 낸다.

**worker 마다 같은 규칙은 스킬이 직접 넘긴다. 저장소에는 그 저장소의 값과 고유 규칙만 둔다.**
띄울 때마다 orch 가 [공통 규칙](../templates/spec-common.md), 저장소 값, 저장소 고유 규칙을 합쳐 워크트리의 `.orch/worker-specs/spec-common.md` 에 쓴다. 공통 규칙은 저장소에 복사하지 않는다.
이미 띄운 worker 의 문서는 바뀌지 않는다. 후속 지시도 처음 받은 문서를 가리킨다.

| 저장소가 정하는 것 | 자리 |
| --- | --- |
| 값(검증 명령, 포맷 명령 같은 것) | 설정 `worker.common`. 이름과 기본값은 [설정 표](overlay.md#마무리-설정-파일)가 소유한다 |
| 고유 규칙 | 지시서 폴더의 `spec-common.md`. 첫 줄에 `orch-common: own` 정리 표시가 있다 |

개별 지시서는 `common` 에 저장소 파일의 절대 경로를 적는다. 상대 경로면 `spec-lint` 가 `공통 참조` 경고를 낸다. 띄울 때 합친 문서의 경로로 바뀐다.
그 경로가 저장소 파일의 자리(`finish.specs_dir`, 없으면 `specs/`)와 다르면 파일이 있을 때만 쓰고, 없으면 띄우지 않는다. 옛 줄 형식은 지시서와 같은 폴더의 파일을 본다.

고유 규칙은 목록 항목으로 적는다.

- 공통 규칙 하나를 다르게 하려면 항목의 첫 줄 끝에 `<!-- orch-rule: 이름 -->` 을 적는다. 그 규칙은 저장소 문장만 한 번 나온다. 이름은 공통 규칙 파일에서 찾는다. 빼는 기능은 없으니 그 저장소에 맞는 문장으로 바꿔 쓴다.
- 공통 규칙에 없는 이름, 같은 이름 둘, 한 항목에 이름 둘, 하위 줄에만 있는 이름이면 띄우지 않고 줄을 알린다. 스킬이 없앤 이름이면 경고하고 문장은 저장소 규칙으로 남긴다.
- 스킬 문서는 `skills/<스킬>/references/…` 꼴로 가리킨다. 해당하는 설치본에서 찾는다.

`migration` 은 `migrations.dirs`, `migrations.watch`, `adr.dirs` 가운데 하나가 있을 때, `integration-evidence` 는 `queue.integration_tests` 규칙이 있을 때만 들어간다. 바꿔 쓴 규칙은 조건과 관계없이 들어간다.

`공통` 경고는 막지 않는다. 막는 판단은 띄우기가 한다.

| 저장소 상태 | 띄우기 |
| --- | --- |
| 정리했다 | 띄운다. 빠진 값이 든 줄만 빼고 이름과 채우는 방법을 경고한다 |
| 저장소 파일이 없고 값이 모두 있다 | 띄우고 정리 표시만 든 파일을 만든다 |
| 저장소 파일이 없고 값이 빠졌다 | 막는다. 값을 채우거나 "해당 없음"(`false`)으로 둔다 |
| 옛 사본이 남았다 | 막는다. [정리 절차](overlay.md#공통-지시서-사본-정리)를 따른다 |

저장소가 적은 문장에 은퇴한 문구(`orch queue ready`, 옛 `orch() {` 함수 정의, `$TMPDIR` 에 PR 본문 두기, 준비됨을 status 로 보내기)가 남으면 `orch doctor` 가 `DRAFT-CI-RETIRED` 나 `RETIRED-TEXT` 로 줄과 고칠 것을 알린다. 옛 `handoff/` 자리는 `HANDOFF-RETIRED` 이고, 정리한 파일에 있으면 `spec-lint` 도 인계 오류로 막는다. <!-- orch-compat -->
백틱 안 절대경로와 홈 경로가 디스크에 없으면 `spec-lint` 가 그 줄에 `경로` 경고를 낸다.

**실행기 경로는 적지 않는다.** 공통 규칙의 명령은 `orch …` 만 쓴다. 코디네이터가 Codex 같은 Claude 가 아닌 worker 를 띄울 때 worker 셸의 PATH 에 `orch` 실행기와 node 가 있는지 먼저 본다. `orch worker launch`(끝난 worker 에게 맡기는 `worker send --dispatch … --spec` 이 거친다)와 `orch worker resume` 이 보고, `--terminal` 로 이어 쓰는 터미널은 보지 않는다. 원격 환경이면 원격 머신에 확인 터미널을 열어 같은 것을 보고, 같은 경로의 공통 지시서와 지시서가 이 컴퓨터의 것과 같은지도 본다. 문서가 다르거나 확인하지 못하면 띄우지 않는다. 그때는 `orch board handoff` 로 일을 넘긴다. 실행기를 못 찾으면 띄우지 않고 `orch doctor install-cli` 로 `~/.local/bin/orch` 를 깔고 그 폴더를 로그인 셸이 읽는 설정(zsh 는 `~/.zshenv`)의 PATH 에 두라고 안내한다. `~/.zshrc` 에만 둔 PATH 는 읽지 않는다. Claude worker 는 플러그인 `bin/` 이 PATH 에 들어가 보지 않는다. 지시서에 캐시 경로나 저장소 체크아웃 경로를 박지 않는다. 캐시 폴더 이름은 해시라 번들이 갱신되면 사라지고, 체크아웃이 다른 브랜치에 있으면 main 과 다른 스크립트가 돈다. 실행기는 부를 때마다 설치 기록에서 번들을 골라 프로필이 달라도 맞는 번들을 쓴다.
worker 가 고친 orch 명령을 실제 데이터에 돌리게 하는 지시서는 `ORCH_SCRIPTS_DIR=<워크트리>/skills/orch/scripts orch …` 처럼 그 워크트리를 함께 적는다. 워크트리의 `bin/orch` 도 설치된 번들을 골라 옛 코드가 돈다. 그때 실행기가 stderr 에 고른 번들을 알린다.

## 새 지시서 쓰기

[작업 지시서 틀](../templates/spec-work.md)을 복사해 YAML 프론트매터를 채운다. 작업 배경, 할 일, 완료 기준은 닫는 `---` 아래에 적는다. 기존 줄 형식도 전환 기간에 읽는다. 새 지시서 한 파일에서 두 형식을 섞으면 오류다.

| 쓰는 값 | 작성 규칙 |
| --- | --- |
| 작업과 범위 | `version: 1`과 `kind`를 적는다. 기본은 `work`다. 기존 PR의 후속 작업은 `kind: pr`과 `pr` 번호를 적는다. `branch`, `paths`, 공통 지시서의 절대 경로인 `common`을 채운다 |
| 에이전트와 보드 | `worker`에 선택 표의 에이전트, 모델, effort, 행과 이유를 적는다. 행의 후보 밖이면 `outside`에 이유를 적는다. `board`에는 `id`, `new: true`, `none: <이유>` 가운데 하나를 적는다. 이미 있는 항목의 자동 진행 단계는 `step`에 적는다 |
| 기능 단계 | 기존 스펙 경로는 `loop.spec`에 둔다. 새로 쓰면 `loop.new: true`, 루프 없이 가면 `loop.none`에 이유를 적는다. 루프가 있으면 작업 단계는 `loop.stages`에 적는다. 계획을 다음 작업에 넘기면 `loop.plan_handoff: true`를 적는다 |
| 외부 쓰기 | `permissions`에 허락한 동작만 적는다. 값은 `push`, `pr-create`, `pr-ready`, `ci-rerun`, `review-comment`, `pr-comment`다. `pr-ready` 는 `merge.ready_when` 이 있을 때만 적고, worker 가 `gh pr ready` 를 부를 수 있다. 허락이 없으면 `[]`를 쓴다. 완료 기준이 PR 을 연다고 적거나("PR 하나에 고침이 있다", "PR 이 머지됐다" 처럼 PR 을 결과물로 적은 줄도 같다) `loop.stages`에 implementation 이 있는 work 지시서는 `push`, `pr-create`, `review-comment`가 모두 있어야 하고, 빠지면 spec-lint 가 `허락` 발견으로 막으며 고칠 줄을 함께 낸다. 작업 틀은 이 셋을 기본값으로 둔다. PR 생성의 기준 브랜치는 `pr_base`에 적는다 |
| 머지와 남은 PR | Draft 로 여는 보류 이유는 `merge.draft`, Ready 전 확인 조건은 `merge.ready_when` 이다. `merge.ready_when` 은 `merge.draft` 가 있을 때만 적는다. `pr-ready` 와 `merge.ready_when` 이 함께 있을 때만 worker 가 조건의 근거를 확인해 Ready 로 바꾼다. 옛 칸 `merge.hold` 나 본문의 옛 보류 줄이 남아 있으면 `merge.draft` 로 옮기라고 경고한다. 사람이 머지하면 `merge.by: human` 을 적는다. 같은 브랜치에 후속 PR 이 남았으면 `follow_up: true` 를 적는다 |
| 번호 예약 | `reserve.requests`의 항목마다 `kind`, `module`, `name`을 적는다. 시작 명령이 잡은 번호와 파일 위치를 `reserve.results`에 기록한다 |

루프 없이 PR 하나로 고치는 예다. `common` 과 `paths` 는 실제 작업 경로로 바꾼다.

```markdown
---
version: 1
kind: work
branch: fix/retry-message
common: "/repo/.orch/specs/spec-common.md"
paths: ["src/net/retry.ts"]
worker: {agent: codex, model: gpt-6.2-sol, effort: low, row: small-fix, reason: 수정 위치가 정해졌다}
board: {none: 별도 보드 없이 진행한다}
loop: {none: 오류 안내를 바로잡는 작은 수정이다}
permissions: [push, pr-create, review-comment]
---
# 재시도 오류 안내를 고친다

## 할 일

- 재시도 횟수를 넘겼을 때 오류 원인을 안내한다.

## 완료 기준

- 오류 안내 테스트와 CI를 통과하고 PR이 MERGED 상태다.
```

`orch ci log`로 실패 로그를 확인한다. 작업 에이전트가 `--rerun`으로 다시 돌리려면 현재 작업의 새 지시서에 `ci-rerun` 허락이 있어야 한다. 같은 작업의 PR에서 실패한 항목에 적용한다.

시작 메시지에서 작업 에이전트가 쓸 파일 위치를 확인한다. 설계 PR 에는 계획 폴더를 넣지 않는다. 다음 작업에 넘길 계획은 처음부터 `.orch/data/<보드 항목 id>/plan/` 을 가리킨다. 같은 PR 에서 구현까지 마치는 계획의 자리는 [plan-lifecycle.md](../../plan/references/plan-lifecycle.md) 의 `계획 폴더의 자리와 머지 전 검사` 가 소유한다. 일회성 파일과 PR 본문은 작업 환경에서 `orch paths tmp`로 만든 고유 폴더에 둔다. 여러 날 다시 쓸 자료는 `orch paths root` 아래 보드 항목 ID의 자료 폴더에 둔다.

작업 지시서에는 만들 파일의 목적이나 이름을 적는다. 자동으로 배정하는 출력 위치를 직접 정하면 새 형식은 검사에서 멈추고 기존 형식은 경고가 나온다. 이미 있는 계획을 읽기 위한 경로와 코디네이터가 읽을 [인계 파일](replying.md#인계-파일을-둔다)은 계속 안내할 수 있다.

- 계획을 넘길 때는 본문에 `tasks/<계획>/` 또는 해당 phase 문서 경로를 적는다. `spec-lint` 는 `변경 파일` 표에서 `paths` 또는 `담당` 범위 밖인 경로를 경고한다. 신규 파일도 대조하므로 빌드 결과나 책임 문서가 빠졌으면 띄우기 전에 보완한다.
- 설계가 이번 PR 의 `PR N 시작 전 실측` 을 요구하면 `## 배경` 에 `PR N 시작 전 실측 결과: …` 형식으로 측정값과 결론을 적는다. `spec-lint` 는 본문에서 가리킨 설계나 구현 단계의 스펙 옆 `design.md` 를 읽고 같은 PR 번호의 결과 줄이 빠지면 경고한다. PR 번호는 보드 줄, 브랜치의 `-prN`, 구현 단계 순으로 찾는다. 번호를 알 수 없고 실측을 요구한 PR 이 하나면 그 PR 을 확인한다.
- `handoff/` 또는 orch 루트 아래의 `handoff/` 를 옛 인계 자리로 검사한다. `src/handoff/` 같은 하위 폴더와 Git 이 추적하는 경로는 이 판정에서 뺀다.

fos-skills 에서 프로세스를 띄우는 테스트를 한 묶음씩 옮길 때는 `scripts/team-export/export-to-team.ts` 의 `SHARED_SKILLS` 를 보고 git 가짜 경로를 적는다. 목록에 든 스킬은 스킬 폴더 안 `scripts/kit/git-memory.ts` 를 쓴다. 사본이 없으면 저장소 루트에서 스킬의 상대 경로를 `SKILL_DIR` 에 넣어 `node scripts/repo-checks/sync-kit.ts --add "$SKILL_DIR" git-memory.ts` 로 만든다. 목록 밖 테스트는 `modules/testkit/git-memory.ts` 를 쓴다.

잘못된 YAML 때문에 어느 브랜치에 속한 지시서인지 확인할 수 없으면 그 저장소의 자동 머지를 멈춘다. 머지 전 검사에 나온 지시서와 줄을 확인해 고친다.

### 기존 지시서를 옮긴다

줄 형식 지시서는 `orch spec migrate <지시서>` 로 바꾼다. 기본은 미리보기이고, 바꿀 프론트매터와 지울 줄을 보여 준다.
허락 문장은 자연어라 미리보기가 원문과 추정한 동작 목록을 함께 낸다. 그 작업에 이미 허락한 동작을 확인한 뒤 `--write --permissions push,pr-create` 처럼 명시해 쓴다. 허락 줄의 조건(draft, force push 금지)은 본문에 `허락 원문` 줄로 남는다.
옮긴 뒤 PR 준비 보고나 남은 PR 판정이 옛 판독과 달라지면 쓰지 않고 이유를 알린다.
보드 항목 줄이나 루프 선택 줄이 없으면 먼저 적고 다시 돌린다. `experiment:` 줄은 프론트매터 `experiment` 칸(`name`, `candidates`)으로 옮긴다. 줄 형식이 틀렸으면 옮기지 않고 이유를 알린다.

### 새 작업에 YAML 을 요구한다

저장소 설정 `worker.require_frontmatter` 를 켜면 그 저장소에서 처음 띄우는 줄 형식 지시서는 `spec-lint` 가 `전환` 오류로 막는다. `--lint-ack` 으로도 넘기지 못한다.
이 지시서로 띄운 기록이 있거나 이어 띄우는 지시서(재시도, 재시작, 후속)는 경고만 받고 옛 형식으로 끝낸다.
켜기 전에 그 저장소의 전환을 확인한다. `orch spec common-check --repo <저장소>` 가 `COMMON-OK` 이고, 새 틀로 쓴 지시서 하나가 `orch spec lint` 를 통과하면 전환한 것이다.
대상 저장소가 모두 확인을 마치면 코디네이터가 저장소마다 `orch config set worker.require_frontmatter true --json` 으로 켠다.

## 넣을 것

아래의 실행 값 작성법은 기존 줄 형식에 적용한다. 본문, PR 단위, 검증과 완료 기준은 두 형식에 적용한다.

- 브랜치 이름을 `` 브랜치: `feature/x` `` 형식의 줄로 적는다. 백틱 안이 이름이고, 같은 줄에 다른 말이 있어도 된다.
  `spec-lint` 는 새 실행 지시서에서 이 줄이 없거나 둘 이상이거나 이름에 백틱이 빠지면 띄우기 전에 오류를 낸다.
  `make-worktree` 가 이 줄을 읽어 워크트리를 만들고, 6단계가 push 한 원격 브랜치를 이 값과 대조한다.
  예전에 머지된 PR 의 브랜치 이름은 다시 쓰지 않는다. 스크립트가 원격에 남은 같은 이름은 거부하지만, 지워진 옛 이름은 알지 못한다
- 다른 PR 이 배포된 뒤에 머지하려면 지시서에 `merge.draft` 로 이유를 적고 PR 을 Draft 로 연다. 머지 전 검사는 Draft 와 미완료 리뷰를 `HOLD` 로 알린다. 배포를 확인하고 Ready 로 바꾸면 기존 머지 조건을 적용한다. 조건 문장에 `merge.draft` 가 없으면 spec-lint 가 이유를 적으라고 경고한다.
- 마이그레이션과 번호 붙은 ADR 은 공통 지시서의 번호 예약 항목(`migration`)을 따른다. 인자, 결과 줄, 실패 처리는 `orch queue reserve --help` 에 있다.
  지시서에 잡아 준 모듈과 이름으로 다시 부르면 같은 예약을 찾는다. 마이그레이션 PR 은 기준 브랜치를 합친 뒤 같은 모듈과 이름으로 다시 확인한다. `renewed` 면 파일 이름과 참조를 바꾼다.
  Flyway 의 out-of-order 는 켜지 않는다. 코디네이터가 이 PR 이 다른 PR 을 막는다고 알리면 `--again --rename` 으로 새 번호를 받고 파일 이름을 바꾼다. 이 브랜치가 같은 모듈에 예약을 여럿 잡았으면 `--again <옛 번호> --rename` 으로 바꿀 예약을 고른다.
- 이 일이 마이그레이션이나 번호 붙은 ADR 을 더하면 `번호 예약: <sql|java|adr> <모듈> <영문 이름>` 줄을 하나씩 적는다(예: `번호 예약: sql analysis-api care profile refresh`).
  `orch worker launch` 가 띄우기 전에 그 번호를 잡아 지시서의 「잡아 준 번호」 블록에 적고, worker 는 그 경로를 쓴다. 병렬로 띄운 두 worker 가 같은 번호를 고르는 일을 띄우는 순간에 막는다.
  줄 꼴과 실패 처리는 `launch-worker.ts` 머리 주석의 차례 1-2 와 `lib/spec/spec-reserve.ts` 가 소유한다. 계약 버전은 잡지 않는다. 계약 머리 충돌은 머지 단계의 자동 합치기(`overlay.md` 「계약 머리 자동 합치기」)가 푼다
- 기존 줄 형식은 `## 할 일` 제목 아래 첫 줄에 기능 루프를 쓰는지 적는다. 새 형식은 프론트매터의 `loop` 에 적는다.
  꼴과 예, 고르는 기준, 예외는 [`feature-loop.md`](feature-loop.md) 의 「루프를 쓸지 정한다」 가, 판정 규칙은 `spec-lint.ts` 머리 주석의 「루프」 가 소유한다
- 이미 있는 GitHub 이슈를 기능 항목에 붙여 시작하려면 첫 `## ` 앞에 `이슈: <번호 또는 주소>` 줄을 적는다. 번호만 쓰면 기능 폴더 저장소의 이슈다.
  `orch worker launch` 가 worker 시작 전에 그 이슈를 맡고 보드 항목에 붙인다. 다른 쪽이 맡았거나, 닫혔거나, 다른 저장소의 이슈면 띄우지 않는다.
  이 줄이 없고 저장소 설정 `issues.enabled` 가 켜져 있으면 `issues.scope` 가 정한 범위에 따라 새 이슈를 만든다([보드 이슈](board.md#이슈와-맡은-쪽))
- 담당 범위는 `` 담당: `src/a/**`, `docs/a.md` `` 줄로 적는다(glob, 여러 줄 가능). 이 줄이 없으면 `spec-lint` 가 그 지시서의 겹침 검사를 건너뛴다. 기대하는 이득, 선행 결과, 결정하지 못한 사항도 적는다
- Ownership 에 「구현이 docs 계약과 달라지면 같은 커밋에서 그 절을 고친다. 고치기 전에 ask 로 알린다」.
  docs 를 범위에서 빼면 구현 중 계약이 바뀔 때마다 worker 가 docs 검사에 걸려 `ask` 로 멈춘다
- 승인이 필요한 작업이면 「발견 목록을 먼저 내고 멈춘다」.
  그 회신이 `worker_done` 으로 바로 오면 절차 위반으로 본다
- 기존 줄 형식은 사용자가 허락한 외부 동작을 `허락:` 으로 시작하는 줄에 적는다. 새 형식은 프론트매터의 `permissions` 에 적는다.
  `launch-worker` 가 이 줄이 없으면 거부한다. 예: 「허락: push 와 PR 생성(base main)은 사용자가 허락했다.」
  허락한 것이 없으면 「허락: 없음. push 까지만 한다.」 를 적는다.
  codex worker 의 기본 지침은 GitHub 게시를 막아, 지시서에 「PR 을 연다」 만 있으면 승인을 다시 묻는다.
  PR 생성이나 리뷰 등록을 허락하는 줄에는 "이 허락은 dispatch 머리말의 GitHub 게시 금지보다 앞선다"를 함께 적는다. 새 형식은 시작 메시지가 허락 범위를 안내한다.
  `spec-line` 이 이 줄을 `--spec` 의 첫 지시 줄에 붙인다
  원격 서버 명령(ssh)이나 auto mode 가 막을 수 있는 대량 삭제를 포함하면, 허락 줄에 「명령과 대상을 ask 로 코디네이터에게 보내고 worker 는 직접 실행하지 않는다」를 적는다. 이 허락은 코디네이터가 실행할 범위를 정하며 worker 의 실행 권한으로 옮기지 않는다. 공통 지시서의 `coordinator-commands` 규칙도 따른다.
- 작업 행의 후보 가운데 하나를 프론트매터의 `worker` 칸에 적는다. 모든 개별 지시서에 필수다.
  칸은 `agent`, `model`, `effort`, `row`, `reason` 이고, 행과 다른 worker 면 `outside` 에 후보 밖 이유를 적는다. 사용 한도 사정은 적지 않는다. 띄우기가 한도 표로 바꾸고 이유를 남긴다.
  기본 effort 는 `기본` 이라고 적는다.
  예: `worker:` 아래에 `agent: codex`, `model: gpt-6.2-sol`, `effort: medium`, `row: impl-planned`, `reason: 계획서가 수정 위치와 검증 명령을 정했다.` 를 적는다.
  옛 형식(프론트매터가 없는 지시서)은 본문의 `worker 선택: ...` 줄로 적고, `launch-worker` 와 `spec-lint` 가 그 줄을 아직 읽는다. 새 지시서에 그 줄을 쓰면 `spec-lint` 가 옛 실행 줄로 거절한다. 옛 지시서는 `orch spec migrate` 로 옮긴다.
  행과 worker 는 [`agent-selection.md`](agent-selection.md) 가 소유한다. 문서 수정의 내용과 난도로 행을 고르고 어려운 행은 그 까닭을 이유에 적는다.
  새 지시서에 `비교:` 항목이나 `experiment:` 줄(새 형식은 `experiment` 칸)을 쓰면 `spec-lint` 와 `launch-worker` 가 거절한다. 선택 오류는 `--lint-ack` 으로 넘기지 못한다.
  코드 블록과 인용의 예시는 검사하지 않는다. 비교 항목은 선택 줄에서 이유·후보 밖 이유가 시작되기 전의 항목 머리만 검사하고 이유 문장 속 낱말은 허용한다.

- PR 을 열게 하면 「PR 본문 파일은 `orch paths tmp` 로 만든 고유 임시 폴더에 `pr-body-<워크트리 이름>.md` 처럼 작업 이름을 넣어 쓰고 PR 이 열릴 때까지 지우지 않는다. `pr-body.md` 같은 고정 이름은 다른 PR 의 본문과 섞여 `spec-lint` 가 `본문` 경고로 알린다. 경로는 status 나 `worker_done` 에 적는다」 도 적는다. 권한 거부로 worker 가 PR 을 못 열거나 열지 않으면 본문을 `from-workers/pending/<워크트리 이름>/` 에 두고 그 절대경로를 보고하게 한다. 코디네이터는 worker 의 세션 임시 폴더를 열 수 없다. 저장소의 `.orch/` 에는 두지 않는다
- 미리보기 HTML 과 리뷰 답변 초안도 worker 세션 임시 폴더에 두게 한다. PR 등록이 허락된 일이면 PR 본문 미리보기는 만들지 않아도 된다. `from-workers/` 에는 worker 가 돌려주는 파일만 둔다: 게시가 막혀 대신 게시할 본문(`from-workers/pending/<워크트리 이름>/`, 번호가 나오면 `from-workers/pr-<PR 번호>/`)과 ask 로 확인받을 본문이다. worker 에게 줄 입력은 `specs/<지시서 이름>/` 에 두고 `.orch/specs/<지시서 이름>/` 나 절대경로로 적는다. 자리와 정리는 [`replying.md`](replying.md) 의 「인계 파일을 둔다」 가 소유한다
  옛 `handoff/` 경로는 접두와 꼴에 상관없이 `인계` 오류다. 아무도 읽지 않으므로 `from-workers/` 의 같은 꼴을 안내한다. `from-workers/` 의 두 꼴 밖 경로나 미리보기를 쓰라고 적은 지시서도 `인계` 오류다. 앞에 경로가 있는데 그 경로가 `.orch/`, `$(orch paths root)/`, orchDir() 절대 경로가 아니면 저장소 루트나 워크트리의 절대 경로와 상대 경로라 같은 오류이고, 고칠 자리에 그 절대 경로의 from-workers/ 를 적는다. ORCH_DIR 로 옮긴 루트도 그 절대 경로로 통과한다. 그 경로에 공백이 있어도 통과한다. 따옴표로 감싼 `$(orch paths root)` 도 통과한다. Markdown 링크와 문장 괄호는 접두가 아니다. 접두가 없는 `from-workers/...` 는 꼴만 본다. 이미 있는 `from-workers/` 파일을 그 지시서 자신의 반환 자리(`pending/<자기 워크트리 이름>/`, `pr-<머리의 pr>/`) 밖에서 가리키면 코디네이터 입력으로 보고 오류를 내며 `specs/<지시서 이름>/` 를 안내한다. 다시 띄울 때 앞 worker 의 결과는 `## 재개` 절에 적으면 통과한다. 지시서 첨부는 `.orch/specs/<지시서 이름>/` 나 절대경로로 적는다. `$(orch paths root)/specs/` 는 worker 사본 복사기가 풀지 못해 `첨부` 오류다. `.orch/data/` 는 지시서의 보드 항목 id 폴더만 쓴다(`자료` 오류). 폴더 규칙은 [`overlay.md`](overlay.md) 의 「작업 산출물의 자리와 지우는 때」 가 소유한다
- PR 을 열게 하면 「PR 은 기준 브랜치를 base 로 따로 연다. 다른 PR 브랜치를 base 로 두지 않는다」 도 적는다.
  앞 PR 브랜치를 base 로 연 PR 은 앞 PR 을 `--delete-branch` 로 머지하면 자동으로 닫히거나 앞 브랜치로 머지된다
- 지시서 하나는 PR 하나로 쓴다([`SKILL.md`](../SKILL.md) 원칙). 설계 문서만 따로 PR 로 올리지 않고 설계와 구현을 한 PR 에 담는다. PR 이 둘 이상 필요한 일은 지시서를 나누고, 뒤 지시서는 앞 PR 이 머지된 뒤 쓴다.
  **완료 기준은 PR 하나의 MERGED 다.** PR 을 열지 않는 예외는 바로 다음 줄이 정한다. 계획이 PR 여럿이면 지시서에 「이 지시서는 PR1 만 맡는다. 뒤 PR 은 코디네이터가 새 지시서로 띄운다」 와 뒤 PR 목록(참고)을 `## 완료 기준` 밖의 참고 절에 적는다. 완료 기준에 PR 둘 이상을 적으면 `spec-lint` 가 `완료` 경고를 낸다. worker 하나가 PR 여럿을 이어 맡으면 머지 알림과 완료 기준이 어긋나 worker 가 멈춘다
  같은 브랜치 지시서는 `참고: 뒤 PR` 절이나 `뒤 PR 은 코디네이터가 새 지시서로 띄운다` 문장이 있을 때만 남은 일로 본다. 본문에 `뒤 PR` 이라는 말만 있으면 마지막 PR 로 닫는다.
  PR 을 열지 않는 지시서는 완료 기준에 `worker_done` 첫 줄을 `완료:`로 쓴다고 적는다. PR 없는 완료 보고는 허락 줄에 PR 을 열지 않는다는 문장(`PR 은 열지 않는다`, `스펙만으로 PR 을 열지 않는다`, `PR 없음`)이 있거나 다른 저장소에서 작업을 띄운 경우에만 준비 상태 없이 인정한다. 같은 허락 줄에 `PR 생성` 허락이 함께 있어도 이 문장이 앞선다. `다른 저장소의 PR 은 열지 않는다` 처럼 다른 곳을 가리키는 문장은 세지 않는다. 판정은 `core/completion.ts` 의 `prDecisionOf` 가 소유하고, 허락 줄이 어느 쪽도 정하지 않으면 spec-lint 가 `PR 여부` 경고를 낸다. 완료 기준에 `MERGED`가 없다는 사실만으로 PR 없는 일로 보지 않는다. PR 을 여는 일의 `완료:` 보고는 같은 Task 의 준비됨 상태가 있어야 한다. PR 을 여는 지시서의 완료 기준은 PR 이 MERGED 인 것을 확인하는 데까지 적고, 사람이 머지하면 `merge.by: human` 을 적는다. 둘 다 없이 열린 PR 에서 끝나면 spec-lint 가 `완료 시점` 경고를 낸다. dispatch 머리말은 CI 나 리뷰를 기다리면 바로 `worker_done` 을 보내라 해서 worker 가 완료 시점을 헷갈린다.
- 소계획으로 나누는 일을 맡기면 `orch worker report --body` 로 각 소계획의 `ready:` 보고를 보내도록 형식을 적는다.
  worker 는 다시 worker 를 띄우지 못한다(`nested_worker_depth_exceeded`)
- CI 고침, 리뷰 반영, 충돌 해결처럼 기존 PR 을 마무리하는 지시서에는 `중간 과정: PR #N` 줄을 첫 `##` 제목 앞, 브랜치 줄 근처에 넣는다.
  `launch-worker` 는 첫 `##` 제목 앞에서만 이 줄을 찾는다. 할 일 본문에 같은 글이 인용돼도 중간 과정으로 읽지 않게 하려는 것이다.
  `launch-worker` 가 이 줄을 보고 보드 항목을 새로 만들지 않고, 그 PR 의 기존 항목에 줄 하나만 남긴다([`board.md`](board.md) 의 「갱신 담당」).
  빠뜨리면 같은 워크트리의 항목을 이어 쓰거나 새 항목을 만들어, 한 PR 의 중간 과정이 마일스톤 항목처럼 보드에 쌓인다
- 보드 항목의 단계는 「할 일」 이 아니라 저장소의 마일스톤 단계(`board.steps`, 없으면 PR, 머지)다. 이 일만 다른 단계가 필요하면 `## 보드 단계` 절에 꼬리표 붙은 번호 줄을 적는다.
  꼬리표와 우선순위는 [`board.md`](board.md) 의 「마일스톤 단계」 가 소유한다. 「할 일」 은 worker 가 읽는 구현 세부라 보드에 올리지 않는다
- PR 은 머지될 때까지 만든 worker 가 맡는다. 충돌과 CI 실패도 그 worker 가 풀고 코디네이터는 worker 브랜치에서 직접 풀지 않는다([`replying.md`](replying.md) 의 「충돌과 리뷰 반영은 만든 worker 가 이어 받는다」 가 정한다). 지시서 크기는 `plan` 의 plan 크기 기준을 따른다

**기술 판단과 사용자 판단을 나눠 적는다.**
파일 위치, 테스트 방식, 리뷰 하위 등급 반영 여부처럼 되돌리기 쉬운 기술 판단은 묻지 않고 권장안으로 진행하게 하고, 고른 안을 status 와 PR 본문 「결정」 절에 남기게 한다.
외부 계약 변경, 팀 결정을 뒤집는 것, 외부에 보이는 글, 공유 서버나 DB 쓰기, 비용이 드는 작업, 범위를 넘는 변경, 데이터 삭제만 ask 로 묻게 한다.
나누지 않으면 worker 가 사소한 것마다 묻고 멈추거나, 사용자가 정할 것을 스스로 정한다.

**같은 파일이나 화면, 문서를 고치는 일은 동시에 맡기지 않는다.** 먼저 머지된 쪽 때문에 뒤 PR 이 충돌하고, 충돌을 합치다 다시 깨진다.
겹치는 일은 앞 PR 이 머지된 뒤 그 위에서 시작하게 지시서에 적는다.

### 기능 단계

루프를 쓰는 지시서의 머리에 그 PR 이 맡은 단계를 적는다. 예를 들어 설계 PR 은 `기능 단계: technical-design`, 구현 PR 은 `기능 단계: implementation 2/3 verify` 로 적는다.

PR 줄이 있는 기능 항목의 구현 지시서는 YAML에 `board: {id: feature-a, pr_row: 2}`처럼 설계의 "PR 나눔" 표 번호를 적는다. 옛 형식은 머리의 `PR 줄: 2`를 읽는다. 번호를 생략하면 브랜치 이름의 `-prN`, 설계 PR 나눔 번호(`implementation N/M` 의 N) 순으로 고르고, 근거가 없으면 줄에 붙이지 않고 알린다. PR 줄이 둘 이상이면 차수를 생략한 `implementation` 은 근거가 아니므로, 구현 worker 를 동시에 띄울 때는 지시서마다 `pr_row` 를 적는다. 없는 번호와 이미 머지된 줄은 `spec-lint`가 막는다([board.md 의 PR 줄](board.md#pr-줄)).

단계는 [기능 루프](feature-loop.md) 순서대로 이어 쓴다. 구현 차수를 생략하면 `1/1` 이다. 구현 차수가 남아 있을 때 `docs-consolidate` 를 넣으면 띄우기 전에 멈춘다.

## 띄우기 전 검사

**지시서를 다 쓰면 띄우기 전에 `spec-lint` 로 한 번에 검사한다.** 이번에 띄울 지시서를 모두 넘긴다. 공통 지시서는 넘기지 않는다.
지시서끼리 담당 파일이 겹치거나, 가리킨 함수가 없거나, 금지 명령을 요구하는 것을 띄운 뒤에 알면 worker 가 ask 로 멈추거나 뒤 PR 이 충돌한다.

```bash
orch spec lint --check-overlay "$SPECS_DIR"/spec-a.md "$SPECS_DIR"/spec-b.md
```

`launch-worker` 도 띄우기 전에 같은 검사를 한 번 더 한다(차례는 `launch-worker.ts` 머리 주석이 소유한다). 아직 띄우지 않은 지시서끼리의 겹침은 이 단계의 한 번에 검사하는 호출이 잡는다.
종료 코드 1 이면 발견 줄을 보고 지시서를 고친다. `보드` 발견이면 「붙일 보드 항목」 대로 머리의 세 줄 가운데 하나를 적는다. `--lint-ack` 으로는 넘기지 못한다. `루프` 발견이면 스펙을 확인받거나, `스펙: 새로 쓴다` 로 spec 단계부터 맡기거나, 루프를 쓰지 않을 일이면 `루프 없이: <이유>` 로 고친다. 의도한 겹침이면 `launch-worker --lint-ack "<이유>"` 로 넘기고, 이유는 worker 기록에 남는다. `경로` 경고는 새로 만들 파일이면 그대로 둔다.
**`공통` 경고는 저장소의 공통 지시서에 문제가 있다는 뜻이다.** 옛 사본, 빠진 값, 틀린 규칙 이름을 알린다. 옛 사본과 틀린 이름은 띄우기가 막으므로 먼저 고친다.
**`임시` 경고는 지시서가 임시 폴더의 파일을 가리킨다는 뜻이다.** 필요한 내용을 지시서 본문에 옮기거나 저장소나 orch 폴더에 둔다. **`완료` 경고는** 지시서를 PR1 만 맡게 줄이고 뒤 PR 은 참고 절로 옮긴다. 두 경고 모두 종료 코드에는 넣지 않는다.
`오버레이` 발견은 오버레이나 `.orch/config.json` 이 `origin/<기준 브랜치>` 에 없는 파일을 가리킨다는 뜻이다. 오버레이는 파일을 고치고, 설정은 코디네이터가 `orch config set` 으로 경로를 고친다. 기준 브랜치가 main 이 아니면 `--base` 로 준다.
금지 문구가 든 줄이 정말 필요하면 그 줄을 `예외:` 로 시작한다.
코디네이터 소유 경로, 소유 계약, 저장소의 금지 문구, 추가 전용 폴더(PR 마다 새 파일만 더하는 변경 이력 조각 폴더)는 오버레이의 `## spec-lint` 절에 둔다. 형식은 스크립트 머리 주석이 소유한다.

## 리뷰 worker 지시서

`리뷰 PR: #N`이 있으면 PR N 의 항목에 리뷰 줄로 붙는다. `보드 항목 id:`를 적지 않아도 된다. 완료 항목도 다시 열지 않는다.

머리의 `보드 항목: 새로`는 자동 붙이기를 끈다. `보드 항목 id:`와 함께 쓰면 spec-lint 오류다.

### 붙일 보드 항목

보드 파일이 있는 저장소에서는 지시서가 어느 보드 항목의 일인지 정해져야 띄운다.
머리에 `보드 항목 id:` 가 없으면 띄우기가 같은 워크트리, 브랜치(`브랜치:` 줄), 업무 번호, 기능 폴더(`루프를 쓴다(스펙: <경로>)` 의 폴더) 순으로 열린 항목을 찾아 붙인다.
찾지 못하거나 같은 업무·기능의 항목이 둘이면 `spec-lint` 가 `보드` 오류로 막는다. 머리에 아래 세 줄 가운데 하나를 적는다.

```text
보드 항목 id: req-fos-skills-51
보드 항목: 새로
보드 항목 없음: 한 번 돌리고 끝나는 조사다
```

`보드 항목 id:` 는 그 항목에 붙이고, `보드 항목: 새로` 는 새 항목을 만들고, `보드 항목 없음:` 은 항목 없이 띄운다.
새 항목의 id 는 같은 워크트리의 열린 항목이 없으면 `--name`, 그다음 워크트리 이름이다.
찾지 못했다는 오류에는 제목이나 브랜치의 낱말이 겹치는 열린 항목을 최대 세 개 붙여 보여 준다. 이어질 항목이 있으면 그 id 를 적는다.
`보드` 오류는 `launch-worker --lint-ack` 으로 넘기지 못한다. 넘기면 이어질 항목이 있어도 워크트리 이름으로 따로 항목이 생기기 때문이다.

`보드 항목 없음:` 은 이유가 비거나 `보드 항목 id:` 와 함께 쓰면 오류다.
이유에 기존 보드 항목 id 가 들어 있으면 `보드 항목 id:` 로 연결할 항목을 명시한다.
찾거나 적은 항목이 다른 기능 폴더를 따라가면 막는다. `기능 단계:` 의 첫 단계가 보드의 다음 단계(`[ask] 기능 <단계>` 줄)와 다를 때도 막는다.
찾는 순서와 시작 단계 규칙은 `core/board-find.ts` 머리 주석이 소유한다.
[검증 지시서 틀](../templates/spec-verify.md)은 `kind: verify`다. PR 뒤 검증은 `pr` 번호를 적는다. PR 전 검증은 `board.id`와 `target`에 구현 브랜치와 선택한 커밋 SHA를 적는다. 구현과 다른 워크트리를 쓴다.
시작 명령이 그 커밋에 검증 워크트리를 둔다. SHA를 생략한 PR 전 검증은 대상 브랜치 끝을 확인한다. 옛 지시서는 `worker 역할: 검증`과 `리뷰 PR:` 또는 `보드 항목 id:`, `검증 대상:` 줄을 읽는다.
끝난 검증 워크트리와 그것을 만든 `verify/<이름>` 브랜치는 `cleanup-sweep` 이 지운다(`scripts/cleanup/steps/worktrees.ts` 파일 맨 위 설명의 「검증 워크트리」).

남의 PR 을 읽고 리뷰만 쓰는 worker 를 띄울지는 [완료 검증](verification.md) 의 「리뷰는 설정한 결과로 본다」 가 정한다. 지시서가 필요할 때 `orch spec review <PR>` 으로 만든다. 이 명령이 [`../templates/spec-review.md`](../templates/spec-review.md) 를 채워 지시서 폴더의 `spec-review-pr-<N>.md` 에 쓴다.

믿는 리뷰 봇을 설정한 저장소에서는 `REVIEW-SPEC-BOT-WAIT` 줄에 봇 이름을 보여 주고 끝난다. `review_checks` 가 있으면 `REVIEW-SPEC-CI-WAIT` 줄에 체크 이름을 보여 주고 끝난다. 둘 다 있으면 두 줄을 낸 뒤 지시서를 만들지 않는다. 코디네이터가 별도 리뷰 worker 를 맡기려면 `--review-worker` 를 붙인다.
명령이 제목과 YAML의 `pr`, `branch`, `worker`를 채운다. `board: {}`는 대상 PR의 보드 항목에 연결한다는 뜻이다. 구현 worker 는 영구 이력에서 브랜치가 PR head 인 가장 늦은 행으로 찾고, 실제 제공자와 반대쪽의 [리뷰 행 조합](agent-selection.md#리뷰-제공자)을 고른다.
이력에 구현 worker 가 없으면(직접 띄운 PR) `--impl-agent claude|codex` 로 알려 준다. 있는 파일은 `--force` 없이 덮지 않는다. 같은 PR 을 다시 리뷰하면 `--out` 으로 `spec-review-pr-<N>-<꼬리>.md` 처럼 이름을 달리한다. 이 꼴이면 `브랜치:` 줄도 `review/pr-<N>-<꼬리>` 로 채운다. 같은 이름의 브랜치가 이미 로컬이나 원격 추적에 있으면 만들지 않고 다른 꼬리를 안내한다(`--force` 는 같은 브랜치를 다시 쓰는 용도라 보지 않는다).
**「배경」 첫 줄과 「특히 볼 것」 절의 `{{채울 것: …}}` 두 곳은 코디네이터가 채운다.** 남아 있으면 `spec-lint` 가 `채움` 경고를 낸다.
틀이 `review-comment` 허락과 COMMENT 등록, 본문 머리 등급별 건수 표와 결과 첫 줄(`판정: 머지 가능|수정 필요, 차단 N건, 권장 N건`)을 정한다. 결과 status 가 `판정:`, `완료:`, `미완료:` 로 시작하지 않으면 `worker_done` 이 `DONE-SUSPECT` 로 분류된다(`lib/spec/completion.ts`).
틀을 쓰지 않아도 아래 두 줄은 첫 `##` 제목 앞에 둔다.

```markdown
리뷰 PR: #1137
브랜치: `review/pr-1137`
```

**`launch-worker` 가 `리뷰 PR:` 줄을 보고 PR head 를 받아 워크트리를 그 커밋에 detached 로 둔다.** 받는 일은 코디네이터 쪽 `launch-worker` 프로세스가 주 checkout 에서 하고, 받을 때 쓴 임시 ref 는 바로 지운다. 워크트리를 만들 때 `브랜치:` 줄의 `review/pr-<N>` 로컬 브랜치가 생기고, 정리가 지운다.
지시서에는 「worker 는 fetch 하지 않고 준비된 HEAD 를 리뷰한다. 브랜치를 만들거나 `git fetch origin pull/N/head` 를 부르지 않는다」 를 적는다.
worker 의 fetch 는 SSH 별칭 원격에서 인증으로 막히고, worker 가 만든 `pr-N` 브랜치는 정리가 PR 로 찾지 못해 쌓인다.
PR head 를 받지 못해 멈추면 원인을 고친 뒤 같은 지시서로 `--worktree` 를 주어 다시 띄운다. 그때 다시 받아 옮긴다. 이미 PR head 에 놓인 워크트리면 준비 명령을 다시 돌리지 않는다.
파일 이름은 `spec-review-pr-<N>.md` 로 하고, 같은 PR 을 다시 리뷰하면 `spec-review-pr-<N>-<꼬리>.md` 와 `review/pr-<N>-<꼬리>` 로 쓴다. `orch spec review <PR>` 은 파일 이름의 꼬리로 브랜치를 채우므로 수동으로 고치지 않는다.

**생성물이 있어야 테스트가 도는 저장소는 코디네이터가 `orch config set review.prepare "npm ci --ignore-scripts"` 처럼 준비 명령을 정한다.** `launch-worker` 가 PR head 를 꺼낸 뒤 그 워크트리에서 한 번 돌리고 `REVIEW-PREPARE <종료 코드>` 를 낸다.
명령은 저장소마다 달라 스킬은 자리만 둔다. 무거운 생성이면 명령 안에서 `heavy-slot` 으로 감싼다. 감싸는 방법은 [`overlay.md`](overlay.md) 의 「저장소 스크립트에서 orch 부르기」 를 따른다.
준비가 실패해도 worker 는 뜬다. 코디네이터는 0 이 아니면 지시서나 후속 지시로 「생성물이 없어 서비스 테스트는 돌지 않는다」 를 알린다.

**리뷰가 끝난 뒤의 정리는 스크립트가 한다.** 리뷰 워크트리는 `orch cleanup worktree --delete-branch` 로 지운다. detached 워크트리여도 그것을 만든 `review/pr-<N>` 을 함께 지운다.
남은 리뷰 워크트리, 리뷰 브랜치와 리뷰 지시서는 `cleanup-sweep` 이 지운다. 지우는 조건은 `scripts/cleanup/steps/reviews.ts` 파일 맨 위 설명의 「리뷰 흔적」 을 따른다.

## 스킬 개선 후보를 모으게 할 때

worker 가 스킬을 쓰다 막힌 곳은 공통 규칙의 "스킬 개선 후보 보고" 절에 따라 모인다.
후보는 worker 가 아니라 코디네이터가 사용자와 정한 뒤 반영한다. worker 가 스킬 파일을 직접 고치면 같은 스킬을 쓰는 다른 worker 의 절차가 도중에 바뀐다.
쌓인 후보를 다시 보는 주기와 판정 기준은 [`feedback-review.md`](feedback-review.md) 가 소유한다.

worker 가 판단을 정한 일반 기술 개념을 공부 후보로 적게 하려면 「공부 후보 보고」 절을 남긴다. 표지가 빠지면 같은 `공통` 경고가 난다. 후보 기준과 글 쓰기로 넘기는 법은 [`study-candidates.md`](study-candidates.md) 가 소유한다.

worker 가 팀이나 환경에서만 맞는 절차와 사실을 지식 후보로 적게 하려면 「지식 후보 보고」 절을 남긴다. 표지가 빠지면 같은 `공통` 경고가 난다. 적는 기준과 세 후보의 경계는 [`knowledge-candidates.md`](knowledge-candidates.md) 가 소유한다.
