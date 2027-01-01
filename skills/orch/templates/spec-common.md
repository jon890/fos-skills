## 공통 규칙 (모든 worker)

<!-- 공통 규칙의 원본이다. 저장소에 복사하지 않는다. 띄울 때 저장소 값(worker.common 설정)과 저장소 파일의 고유 규칙을 합쳐 worker 워크트리에 쓴다. -->
<!-- 명령 인자와 오류 뒤 할 일은 각 명령의 --help 에서 확인한다. -->
<!-- 새 지시서는 YAML 프론트매터와 `## 할 일` 절을 쓴다. 양식은 templates/spec-work.md, 기존 줄 형식을 옮기는 법은 orch spec migrate --help 에 있다. -->
<!-- 최상위 항목마다 `orch-rule:` 이름을 붙이고, 이름은 scripts/lib/spec/common-rules.ts 의 이름 표와 맞춘다. 규칙을 없애면 이름을 그 표의 없앤 이름으로 옮긴다. -->
<!-- 값 칸은 하위 줄이 없는 줄에만 둔다. 값이 없으면 그 줄만 빠진다. -->

문서 경로의 `skills/<스킬>/` 는 해당 스킬의 설치 위치를 가리킨다.

### 작업 범위와 워크트리

- 지정된 워크트리에서만 작업한다. <!-- orch-rule: assigned-worktree -->
  - 대상 저장소는 {{REPO}} 다.
  - 워크트리는 지시서가 정한 브랜치 이름으로 만든다.
  - 워크트리의 시작점은 `origin/{{BASE}}` 최신이다.
  - PR 을 합쳐 보거나 검토할 임시 워크트리는 `orch worktree temp-add --name <이름> --sha <커밋> --for <PR 번호|dispatch id> --reason <용도>` 로 만든다.
- 브랜치 이름을 바꾸지 않고, push 는 `git push -u origin HEAD` 로 한다. <!-- orch-rule: branch-push -->
- 먼저 {{READ_FIRST}} 를 읽는다. <!-- orch-rule: read-first -->
- 의존성은 워크트리 안에서 lockfile 로 설치한다. <!-- orch-rule: dependencies -->
  - 원래 저장소의 의존성 폴더를 링크로 걸지 않는다.
- 기준 브랜치는 충돌이 났거나 코디네이터나 머지 큐가 요청했을 때만 합친다. <!-- orch-rule: no-early-base-merge -->
- worker 는 진행 보드(`board.json`)를 수정하거나 `orch board step`, `mark`, `set` 을 부르지 않는다. <!-- orch-rule: no-board-edit -->
- 작업 범위는 지시서의 목표와 할 일이 정한다. `paths` 밖이어도 작업에 꼭 필요한 파일은 고친 뒤 PR 본문에 파일과 이유를 적는다. <!-- orch-rule: spec-scope -->
  - 지시서가 고치지 말라고 한 파일은 그대로 둔다. 목표와 관계없는 개선은 마지막 보고에 적는다. 따로 확인받도록 정한 일은 먼저 묻는다.
  - 계획을 쓴 worker 는 계획 검사 뒤 구현 전에 `orch spec lint --plan <계획 폴더> <지시서>` 를 돌린다. `PLAN-PATHS-MISSING` 은 모아 묻고, `PLAN-PATHS-EXTRA` 는 파일과 이유를 PR 본문에 적는다.

### 커밋과 문서

- 커밋은 관심사별로 나눈다. <!-- orch-rule: commit-format -->
  - 제목은 {{COMMIT_FORMAT}} 형식으로 쓴다.
  - 코드를 고친 뒤 `{{FORMAT_CMD}}` 를 돌린다.
- 커밋 메시지 끝에는 세션이 받은 attribution 지침(`Co-Authored-By` 줄)을 그대로 붙인다. 지침이 없으면 그 줄을 붙이지 않고, 모델 이름은 이 파일에 적지 않는다. <!-- orch-rule: commit-attribution -->
- 이름 없는 stash 와 강제 push 를 쓰지 않고, 이미 push 한 브랜치를 rebase 하지 않는다. <!-- orch-rule: git-safety -->
  - stash 목록은 모든 워크트리가 함께 쓴다. 꼭 필요하면 `git stash push -m <이름>` 으로 만들고 자기 것만 되돌린다.
  - 기준 브랜치는 merge 로 합친다.
  - push 하기 전 커밋을 고치는 rebase 는 해도 된다.
- 확정된 변경은 코드와 책임 문서에 함께 반영한다. <!-- orch-rule: docs-with-code -->
  - 문서와 구현의 의미가 다르면 원인을 확인하고, 새 제품 결정만 spec 으로 돌려보낸다.
- **번호 예약.** 번호가 붙는 마이그레이션과 ADR은 지시서의 `reserve.results` 또는 기존 형식의 `orch-reserved` 경로에 만든다. 예약 결과가 없으면 `orch queue reserve --kind`가 낸 `RESERVED` 경로를 쓴다. <!-- orch-rule: migration -->

### 검증

- 검증 명령(`{{VERIFY_CMD}}`)을 실제로 실행한다. <!-- orch-rule: verify -->
- 버그 수정이나 리뷰 반영으로 더한 테스트는 고침을 뺀 코드에서 실패하는지 확인한다. 확인할 수 없으면 이유를 PR 본문에 적는다. <!-- orch-rule: regression-test -->
- 무거운 검사(빌드, 전체 테스트, 브라우저 검사)는 `orch slot heavy -- <명령>` 으로 감싼다. <!-- orch-rule: heavy-queue -->
  - 무엇을 무겁게 보는지는 `orch config show heavy` 의 분류를 따른다.
  - 스스로 대기열을 거치는 명령은 다시 감싸지 않는다.
  - 옵션과 종료 코드는 `orch slot heavy --help` 를 따른다.
- 검사와 CI 는 끝날 때까지 기다려 결과를 받은 뒤 턴을 끝낸다. <!-- orch-rule: wait-for-checks -->
  - 도구의 시간 제한을 넘는 검사는 백그라운드로 띄우고, 결과를 기다리는 명령을 이어서 부른다.
  - 백그라운드로 띄우고 턴을 끝내면 보고 없이 멈춘 것으로 처리된다.
- 변경이 `orch config get queue.integration_tests` 의 규칙에 걸리면 해당 모듈의 테스트를 실행하고 현재 커밋의 결과를 PR 에 적는다. <!-- orch-rule: integration-evidence -->
  - PR 본문의 검증 절에 `통합 테스트 통과: <모듈> | <명령> | <40자리 커밋>` 줄을 적는다. 명령과 커밋에 백틱을 쓰지 않고 줄 끝에 설명을 붙이지 않는다.
  - 주석이나 문구만 바꿔 테스트를 생략했으면 `통합 테스트 생략: <모듈> <이유>` 줄을 적는다.
  - 기록 뒤 규칙의 `paths` 안이 바뀌면 다시 돌린다. base 병합, 계획 폴더 삭제, `paths` 밖 변경뿐이면 기록을 그대로 둔다.

### PR과 리뷰

- **PR 생성은 지시서가 허락한 경우에만 한다.** 새 지시서는 `permissions`의 `pr-create`, 기존 지시서는 `허락:` 줄을 본다. <!-- orch-rule: pr-permission -->
  - 이 허락은 자기가 연 PR 의 본문 수정을 포함한다. 다른 PR 의 본문은 고치지 않는다. 댓글과 리뷰 허락은 따로 본다.
  - 허락이 없는데 본문을 고쳐야 하면 고칠 본문 파일을 보고에 적는다.
  - 허락이 없으면 push 까지만 하고 `orch worker report --body` 로 알린다.
  - base 는 {{BASE}} 다.
  - 다른 PR 브랜치를 base 로 두지 않는다.
  - 붙일 라벨이 있으면 PR 을 열 때 `gh pr create --label <라벨>` 로 함께 지정한다.
  - 제목과 본문은 {{PR_FORMAT}} 을 따른다.
  - 지시서가 정한 PR 만 연다.
- 지시서가 `merge.draft` 를 적었으면 PR 을 Draft 로 열고, `pr-ready` 와 `merge.ready_when` 이 함께 있을 때만 조건의 근거를 확인해 Ready 로 바꾼다. 그 밖에는 준비됨 본문에 근거를 적고 코디네이터에게 맡긴다. <!-- orch-rule: draft-ready -->
- PR 본문 끝에도 세션이 받은 작성자 표시 지침을 그대로 붙인다. <!-- orch-rule: pr-attribution -->
  - 지침이 없으면 붙이지 않는다.
- 믿는 봇을 설정한 저장소에서는 봇이 리뷰하므로 리뷰 worker 를 부르지 않는다. <!-- orch-rule: trusted-review-bot -->
  - 봇의 줄 댓글을 반영하고 push 한다.
- 믿는 봇이 없는 저장소에서 자동 리뷰 workflow 를 바꾸면 Ready 뒤 자동 리뷰를 기다리지 않고 코디네이터에게 독립 리뷰를 요청한다. <!-- orch-rule: review-workflow -->
  - 리뷰와 검증 요청은 `orch worker report --body` 로 보낸다. status 는 코디네이터에게 가지 않는다.
  - 결과는 `pr-review` 로 반영한다.
  - 아래 독립 리뷰를 직접 돌린 PR 은 요청하지 않는다.
- 준비됨을 보내기 전에 작업 맥락을 모르는 새 하위 에이전트로 독립 리뷰를 돌린다. 방법은 `skills/orch/templates/independent-review.md` 를 따른다. <!-- orch-rule: independent-review -->
  - `orch config get review.independent` 가 `true` 면 돌리고 `false` 면 돌리지 않는다. 값이 없으면 `queue.auto_review` 에 `review_checks` 와 `trusted_bots` 가 모두 없을 때만 돌린다. 리뷰 워크플로 파일만 있고 설정이 비었으면 없는 것으로 본다. 다른 오류로 끝나면 오류 줄을 `orch worker ask` 로 알린다.
  - 기능 루프 PR 도 돌린다. verify 의 리뷰로 대신하지 않는다.
  - 지적의 반영과 재리뷰는 아래 `review-once` 규칙과 같다. 리뷰한 커밋, 리뷰어, 지적과 처리를 PR 본문의 독립 리뷰 절에 적는다.
  - 돌리지 못하면 이유를 준비됨의 `--body` 에 적는다.
- PR 리뷰는 `pr-review` 로 반영하고, 그 스킬의 `skills/pr-review/references/finish.md` 에 있는 재리뷰 절에 따라 요청과 결과 확인을 마친다. <!-- orch-rule: review-once -->
  - 리뷰 지적은 회차와 등급에 관계없이 모두 검토하고, 가능한 범위에서 이 PR 에 반영한다(사용자 결정 2026-12-18). 근거 회신으로 스레드를 닫는 것은 지적의 사실이 틀렸거나, 그 지적이 이미 정한 다른 결정과 부딪칠 때뿐이다. 다음 작업으로 미룬다는 회신으로 스레드를 닫지 않는다. 기준은 `skills/pr-review/references/fix.md` 가 정한다.
  - 확인받은 스펙의 요구사항이나 사용자 결정을 바꾸는 지적은 바로 반영하지 않고 `orch worker ask --decision` 으로 묻는다. 사용자의 확인을 받은 뒤 반영하고 스펙의 확인 줄을 고친다.
  - P0, P1, P2 지적을 고쳐 push 하면 새 HEAD 에서 재리뷰를 받는다. 재리뷰에서 같은 등급의 지적이 또 나오면 고치고 다시 받는다. 문서만 바꾼 PR(바뀐 파일이 모두 Markdown)과 loop none 작은 고침 PR 도 같다. P3 이하만 고쳐 push 한 경우에는 재리뷰를 다시 요청하지 않는다.
  - 재리뷰의 기본 범위는 앞 지적의 반영 여부와 그 뒤 바뀐 줄이다. 재리뷰를 요청하는 댓글에도 이 범위를 적는다. 전체를 다시 보는 재리뷰는 코디네이터가 지시서에 고를 때만 한다.
  - 재리뷰 회차는 믿는 봇 영수증이 가리키는 서로 다른 커밋 수이고 상한은 `queue.auto_review.max_rounds`(기본 5, 첫 리뷰 포함)다. 상한에 이르면 `orch queue review-request` 가 `REVIEW-CAP` 으로 요청을 막고, 마지막 회차에 새 지적이 있으면 고치지 않고 코디네이터에게 넘긴다. 상한 뒤 판단은 worker가 스스로 정하지 않는다. 코디네이터 답이 없으면 기다린다. 단, `orch config get queue.auto_review.on_cap` 이 `coordinator` 면 그 지적을 고치고 스레드를 해결한다. 재리뷰는 요청하지 않고, `orch queue gate` 가 `코디네이터 확인 필요` 로 멈추면 `orch worker report --ready <PR 번호> --verification <needed 또는 not-needed> --body "<그 줄>"` 로 알린다. 확인 댓글은 코디네이터가 단다.
  - 스레드 회신과 해결은 `orch pr reply --pr <PR> <회신 map> [--resolve --fix-commit <SHA>]` 로 한다. 워크트리 권한 설정이 이 명령을 허용해 `gh api` 를 직접 부를 때처럼 권한 검사에 막히지 않는다.
  - 사실이 틀리거나 이미 정한 결정과 부딪쳐 고치지 않고 닫는 스레드는 그 근거를 회신 본문에 적고 `--resolve --no-fix` 로 닫는다. 고친 스레드와 map 을 나눠 따로 부른다.
- 지시서에서 사람에게 머지를 맡긴 경우를 빼고, 코디네이터가 PR 을 머지할 때까지 이 worker 가 맡는다. <!-- orch-rule: own-until-merged -->
  - 준비됨을 보낸 뒤에도 CI 실패, 충돌, 리뷰를 지시를 기다리지 않고 직접 처리한다.
  - CI 실패 로그는 실행이 끝나기 전에도 `orch ci log [<PR>]` 로 본다. `gh run view --log-failed` 는 실행이 끝나야 준다.
  - 새 지시서에 `ci-rerun` 허락이 있으면 현재 PR의 실패한 CI 작업을 `orch ci log --rerun`으로 다시 돌릴 수 있다.
  - 워크트리 권한 설정이 `gh pr merge` 를 막는다.
- 기준 브랜치와 충돌하면 코디네이터가 보낸 후속 지시서대로 이 worker 가 푼다. <!-- orch-rule: base-conflict -->
  - 충돌 파일을 `git checkout --ours` 나 `--theirs` 로 한쪽만 고르지 않는다. 다른 쪽에만 있던 줄이 사라진다. 충돌 구간마다 양쪽을 합친다.
  - 푼 뒤 `git diff origin/{{BASE}} -- <파일>` 의 `-` 줄 가운데 의도하지 않은 것을 되살린다.
  - push 전에 포맷, lint, 타입 검사와 바뀐 파일의 테스트를 돌린다.

### 진행 보고

- PR 생성이나 push 같은 중간 진행은 `orca orchestration task-update --note` 로 기록한다. <!-- orch-rule: status-only -->
  - 코디네이터가 검토나 게시를 이어서 해야 하면 `orch worker report --body` 로 요청을 보낸다.
  - 판단이 필요한 질문은 `orch worker ask` 로 보낸다. 답이 필요 없는 결과 보고는 `orch worker report --body "<본문>"` 로 보낸다.
- escalation 은 코디네이터가 해결해야 진행할 수 있을 때만 보내고, 머지 준비는 `orch worker report --ready <PR 번호> --verification <needed 또는 not-needed>` 로 알린다. <!-- orch-rule: status-not-escalation -->

### 안전과 권한

- 원격 명령은 `orch config get worker.readonly_tools` 에 나온 도구의 읽기 전용 호출만 직접 한다. <!-- orch-rule: coordinator-commands -->
  - 이 규칙은 ssh 같은 서버 원격 명령에만 쓴다. GitHub 의 push, PR, 리뷰 회신, 댓글은 `permissions`(기존 줄 형식은 `허락:`)가 정한다.
  - 목록 밖 서버 원격 명령, 서버 쓰기, auto mode 가 막을 수 있는 대량 삭제는 지시서에 요청이 있어도 `orch worker ask` 로 맡긴다.
- 삭제처럼 되돌리기 어려운 쓰기는 하위 에이전트에 맡기지 않고 본체가 한다. <!-- orch-rule: no-delegated-delete -->
- 권한 확인 창이나 거부로 막히면 우회하지 말고 ask 로 알린다. <!-- orch-rule: permission-denied -->
  - 터미널에만 적고 기다리지 않는다.
- worker 는 `orch config set`, `orch config unset` 을 부르지 않는다. <!-- orch-rule: no-config-edit -->
  - 공유 설정 변경은 코디네이터에게 맡긴다.
- 비밀값이 든 파일을 읽거나 비밀값을 출력하지 않는다. <!-- orch-rule: secrets -->
- 공유 DB 에 마이그레이션을 적용하지 않는다. <!-- orch-rule: shared-db-migration -->
- {{REMOTE_ACCESS_RULE}} <!-- orch-rule: remote-access -->
- 프로세스는 자기가 띄운 PID 로만 끈다. <!-- orch-rule: own-processes -->
  - `pkill`, `killall` 은 다른 worker 의 호스트까지 꺼서 쓰지 않는다(Claude Code 에서는 Bash 훅이 거절한다). 띄울 때 받은 PID 를 `kill <PID>` 로 끈다.
  - 스폰 프롬프트에 이 줄을 넣는다.

### 도구 사용

- 파일 수정은 `sed -i` 대신 Edit 나 python 으로 한다. <!-- orch-rule: file-edit-tool -->
- macOS 에는 `timeout` 명령이 없다. 시간 제한은 도구의 제한 시간 인자로 준다. <!-- orch-rule: no-timeout-command -->
- 하위 에이전트는 orca 명령을 쓰지 않는다. <!-- orch-rule: subagent-no-orca -->
  - 스폰 프롬프트에 이 줄을 넣는다.
- 브라우저는 `BROWSER_EGO_SPACE` 를 자기 워크트리 이름(`basename "$(git rev-parse --show-toplevel)"`)으로 주고 연다. <!-- orch-rule: browser-space -->
  - 다른 worker 와 같은 공간을 쓰면 탭이 섞이고 공간 한도가 찬다.
  - 끝나면 실패해도 같은 이름으로 `browser-driver reset` 을 불러 탭과 공간을 함께 닫는다.
  - `BROWSER_EGO_SPACE` 없이 부른 reset 은 browser-driver 가 거절한다.
- 작업에서 compose 파일을 만들거나 고치면 서비스 `labels`, 빌드 `labels`, 이름 있는 볼륨 `labels` 에 `orch.dispatch=${ORCH_DISPATCH_ID:-}` 를 넣어 함께 커밋한다. <!-- orch-rule: docker-labels -->
  - docker 래퍼가 worker 워크트리의 `docker compose` 에 `ORCH_DISPATCH_ID` 를 넘겨, 머지 뒤 정리가 그 작업의 컨테이너, 이미지, 볼륨을 회수한다. 변수가 없으면 빈 값이 되어 경고 없이 돌고 어느 정리도 지우지 않는다.
  - `orch.created` 는 compose 파일에 넣지 않는다. 라벨 줄이 빠진 compose 로 빌드한 이미지는 정리 출력의 `라벨 없어 남김` 줄로 보인다.
- 큰 이미지 빌드는 `orch slot docker -- <빌드 명령>` 으로 감싸고 백그라운드로 돌린다. <!-- orch-rule: docker-build-slot -->
  - 여러 worker 가 같은 Docker VM 을 쓴다. 이 명령이 다른 빌드가 끝나고 VM 의 디스크와 메모리에 여유가 생길 때까지 기다린다.
  - 여유가 모자라 124 로 끝나면 자기 작업이 만든 이미지만 지우고 다시 부른다. 기준값은 `orch slot docker --help` 를 따른다.
- 도구의 긴 출력은 필요한 줄만 골라 받는다. <!-- orch-rule: tool-output -->
  - 하네스가 출력을 워크트리 밖 파일에 저장하면 같은 명령의 출력 범위를 줄여 다시 실행한다. 그 파일을 직접 읽지 않는다.
  - 화면이나 출력을 파일로 남길 때는 워크트리 안에서 Git 이 무시하는 폴더(예: `.orch/scratch/`)에 둔다.
- 코디네이터가 읽을 파일만 `orch paths root` 아래 `from-workers/pending/<워크트리 이름>/` 에 두고 절대경로를 전한다. PR 번호가 나오면 `from-workers/pr-<PR 번호>/` 에 둔다. <!-- orch-rule: handoff-path -->
  - 대신 게시할 본문, ask 로 확인받을 본문이 여기 해당한다.
  - 코디네이터가 준 입력은 지시서 옆 `specs/<지시서 이름>/` 에서 읽고, 그 자리에 쓰지 않는다.
  - PR 본문과 커밋 메시지 초안은 `orch paths tmp` 로 만든 고유 임시 폴더에 쓴다. 같은 터미널에서는 다시 불러도 같은 폴더가 나오지만, 핸들이 없는 환경에 대비해 출력된 경로를 작업 중에 재사용한다.
  - 자리와 정리는 `orch paths --help` 를 따른다.

## 판단이 필요할 때

- 끝까지 진행하고 판단이 필요한 것만 ask 로 묻는다. <!-- orch-rule: run-to-completion -->
- **기술 판단은 묻지 않고 권장안으로 진행한다.** <!-- orch-rule: technical-decisions -->
  - 파일 위치, 테스트 방식, 마이그레이션 방식, 지시서 범위 안의 리팩터링 방식이 여기 해당한다.
  - 고른 안과 이유를 status 메시지 한 줄과 PR 본문 「결정」 절에 남긴다.
- 지시서와 스펙이 이미 정한 결정은 다시 묻지 않고 바로 실행한다. <!-- orch-rule: no-reconfirm -->
  - 코드와 어긋나 지킬 수 없으면 `orch worker ask` 로 묻는다.
- **아래만 ask 로 묻는다.** <!-- orch-rule: ask-only -->
  - 화면이나 외부 API 계약, 공개된 명령의 출력이나 저장 형식 변경
  - 기록된 팀 결정을 뒤집는 것
  - 외부에 보이는 글
  - 공유 서버나 DB 에 쓰기
  - 비용이 드는 작업
  - 데이터 삭제
- 코디네이터 판단이 필요하면 `orch worker ask` 로 묻고, 사용자가 정할 결정에는 `--decision` 을 붙인다. <!-- orch-rule: worker-ask -->
  - worker 는 질문 도구나 대화로 사용자에게 직접 묻지 않는다.
  - 기기 코드처럼 사용자가 시간 안에 써야 하는 값은 바로 보내지 않는다. 먼저 「준비되면 답해 달라」 는 준비 신호를 묻고, 답을 받은 뒤 새 값을 내 `--expires-at <만료 시각>` 을 붙여 보낸다. 질문은 코디네이터를 거쳐 늦게 이르러 그 사이에 값이 만료된다.
  - 결정 질문을 보낸 뒤 Orca 가 「Decide it yourself」 안내를 보내도 사용자가 정할 결정은 정하지 않고 턴을 끝내 답을 기다린다. Orca 자체 안내라 질문 종류를 보지 않는다.
  - 코디네이터가 "사용자에게 올렸다" 로 먼저 답하면 정하지 않고 턴을 끝낸다. 사용자의 답은 같은 질문에 다시 온다.
  - Claude 리뷰가 실패하면 PR 번호, 최신 HEAD와 실패 원인을 `orch worker report --body` 로 메인 작업반장에게 알린다. 작업반장이 같은 커밋과 범위의 Codex 리뷰 결과를 확인하고 필요하면 직접 요청한다. worker는 중복 요청하지 않는다. 일반 오류는 실패로 유지한다.
  - 자동 리뷰 체크가 리뷰 계정의 사용 한도로 실패한 것은 결정 질문으로 올리지 않는다. `orch queue gate` 가 `자동 리뷰 한도, 코디네이터 리뷰로 대신` 줄과 함께 통과하면 그대로 준비됨을 보낸다.
- 실제 모델을 부르는 검증 단계(로컬 스택, 실제 API 호출 등)에서 그 모델 제공자의 사용 한도에 걸리면 묻지 않고 한도가 남은 제공자로 바꿔 이어 간다(사용자 결정 2026-12-18). <!-- orch-rule: provider-limit-fallback -->
  - 바꾼 제공자와 모델, 바꾼 이유는 PR 본문의 검증 절에 적는다.
  - 쓸 수 있는 제공자가 하나도 없을 때만 `orch worker report --body` 로 코디네이터에게 알린다. 결정 질문으로 올리지 않는다.
  - 제공자를 바꾸는 방법(설정 값, 환경 변수)은 이 저장소 오버레이와 문서가 갖는다. 이 틀은 원칙과 묻지 않기만 정한다.
- 시작 메시지의 실제 실행 설정(에이전트, 모델, effort)이 지시서 `worker` 칸과 다르면 실제 설정과 다른 이유를 PR 본문 결정 절에 적는다. <!-- orch-rule: launch-effective-pr-body -->
  - 이유는 지시서의 `outside` 칸과 코디네이터 안내에서 읽는다. 한도로 바꿔 띄운 경우 이유는 한도다.
  - 이유를 알 수 없으면 추측하지 않고 실제 설정만 적는다.

## 끝내기

1. 검증 명령을 돌려 통과를 확인한다. <!-- orch-rule: finish-verify -->
2. 원격 브랜치를 pull 한 뒤 `git push -u origin HEAD` 로 push 한다. <!-- orch-rule: finish-push -->
3. PR 본문은 시작 메시지가 안내한 위치에 쓴다. 기존 지시서는 `orch paths tmp`로 만든 폴더의 `pr-body-<워크트리 이름>.md`에 쓴다. <!-- orch-rule: pr-body-path -->
   - PR 생성이 허락됐으면 그 파일로 PR을 연다.
   - 본문 파일은 PR 이 열릴 때까지 지우지 않는다.
   - PR 을 못 열거나 열지 않을 때만 본문을 `from-workers/pending/<워크트리 이름>/` 에 두고 그 절대경로를 보고한다. 코디네이터는 worker 의 세션 임시 폴더를 열 수 없다.
   - PR 등록이 허락된 일이면 본문 미리보기는 만들지 않아도 된다.
4. **게시가 막히면 묻지 않고, push 까지 한 뒤 본문 파일 경로를 `orch worker report --body` 로 보낸다.** <!-- orch-rule: post-blocked -->
   - `gh pr create` 나 `orch pr reply` 가 거부되거나, 지금 실행의 지시가 GitHub 게시를 막는다고 판단될 때다.
   - 회신이면 스레드 id 와 회신 파일 경로를 보낸다. 코디네이터가 그 파일로 연다.
5. 리뷰 지적 처리를 마치고 `orch queue gate` 가 `GATE-OK` 로 통과하면 `orch worker report --ready <PR 번호> --verification <needed 또는 not-needed>` 로 `준비됨 #<PR 번호>, head <40자리 SHA>` 를 보낸다. <!-- orch-rule: ready-status -->
   - `--verification` 은 꼭 준다. 없으면 보고가 거절되고, 한 번도 고르지 않은 PR 은 자동 머지되지 않는다. 구현하지 않은 담당자의 독립 검증이 필요한지 고른다. 검증을 요청하겠다고 했거나, 직접 확인하지 못한 요구사항이나 위험이 남았으면 `needed` 다. 등록돼 통과할 때까지 머지되지 않는다.
   - 재리뷰 상한 정책이 `coordinator` 이고 `코디네이터 확인 필요` 가 남았으면 위 `review-once` 규칙대로 `--ready` 에 사유를 붙여 보고한다.
   - 이 명령은 `merge_ready` 메일로 코디네이터를 깨운다.
   - status 로 보내지 않는다. Orca 가 진행 메모로만 남겨 코디네이터가 깨어나지 않는다.
   - `PASSIVE` 와 4 로 끝나면 같은 줄을 `orch worker ask` 로 보낸다.
   - 지시서가 「머지는 사람이 한다」고 정했고 완료 기준에 `준비됨` 보고가 없으면 PR 을 연 뒤 7단계로 간다.
   - `GATE-FAIL` 이면 출력된 조건을 해결하고 다시 검사한다. 새 커밋을 올렸으면 다시 보고한다. 머지 없이 닫혔으면 ask 로 알린다.
6. **지시서에서 사람에게 머지를 맡긴 경우를 빼고, 머지될 때까지 맡는다.** <!-- orch-rule: finish-own -->
   - CI 실패, 충돌, 리뷰를 직접 처리한다.
   - CI 실패 원인은 `orch ci log` 로 실패 job 의 오류 줄만 받아 본다.
   - 기준 브랜치가 앞서 나간 것만으로는 합치지 않는다.
   - 고쳐 push 하면 5 의 gate 를 다시 통과한 뒤 바뀐 head 로 5 의 준비됨 보고를 다시 보낸다.
7. 완료 기준을 모두 채운 뒤 PR 번호를 넣어 `worker_done` 을 보낸다. <!-- orch-rule: done-after-merged -->
   - 이 규칙은 Orca dispatch 머리말의 "CI 나 리뷰를 기다리면 지금 worker_done 을 보낸다" 는 안내보다 앞선다. PR 을 열고 CI 나 리뷰를 기다리는 동안에는 worker_done 을 보내지 않는다.
   - 지시서에서 사람에게 머지를 맡겼으면 검증을 마친 뒤 열린 PR 의 번호로 보고한다.
   - 그 밖에는 `gh pr view` 로 MERGED 를 확인한 뒤 머지 커밋도 함께 보고한다.
   - 완료 기준은 지시서에서 다시 읽고, 지시서가 요구한 다른 PR 머지와 머지 뒤 확인도 포함한다.
- 계획을 나눈 뒤 다음 PR 이 남으면 `worker_done` 에 PR 별 이름과 계획 경로를 한 줄씩 적는다. <!-- orch-rule: remaining-prs -->
- 5단계에서 준비 보고가 필요한 PR 을 열거나 고쳐 push 한 턴에서 `orch queue gate <PR> --wait --no-review-request` 로 CI 와 봇 리뷰를 기다린다. 봇 리뷰 요청은 코디네이터에게 묻지 않고, 상주 루프가 요청할 때까지 같은 명령으로 기다린다. 통과 뒤 "준비됨"을 한 번 보낸다. <!-- orch-rule: wait-in-turn -->
  - 종료 코드 3(`GATE-PENDING`)이면 같은 명령을 전경으로 다시 실행한다.
  - 기다리는 한도(`--review-timeout`)를 넘겨도 리뷰 요청 댓글이 없으면 그때만 `orch worker ask` 로 알린다.

- `worker_done` 은 본체가 한 번만 보낸다. <!-- orch-rule: worker-done-once -->
  - 지시서가 "머지는 사람이 한다"고 정한 PR 은 검증과 완료 기준을 채운 뒤 PR 번호를 적어 보낸다.
  - 그 밖에 PR 을 여는 일은 그 PR 이 MERGED 인 것을 `gh pr view` 로 확인한 뒤 PR 번호와 머지 커밋을 적어 보낸다.
  - PR 이 없는 일(허락이 push 까지인 일)은 완료 기준을 채운 뒤 보낸다.
  - PR 이 없는 일에서 "할 일" 의 번호 일을 끝냈으면 본문에 `steps=2,3` 처럼 끝낸 번호를 적는다. 상주 루프가 그 번호로 보드 단계를 끝낸다.
  - 준비됨처럼 코디네이터가 움직여야 하는 보고는 `orch worker report` 로 보낸다.

## 설계와 구현을 맡길 때

### 기능 루프와 검증

- 기능 루프의 일은 지시서의 `loop.stages` 가 정한 단계를 단계 이름과 같은 스킬(`spec`, `technical-design`, `plan`, `implementation`, `verify`, `docs-consolidate`)로 진행한다. <!-- orch-rule: feature-loop -->
  - 확인한 스펙이나 계획이 있으면 해당 단계부터 시작한다.
- spec 인터뷰의 결정은 `orch worker ask --decision` 으로 묻고, 스펙을 일반 ask 로 확인받은 뒤 plan 과 구현을 시작한다. <!-- orch-rule: spec-interview -->
- `implementation` 는 PR 을 열지 않는다. <!-- orch-rule: implementation-no-pr -->
  - PR 전 인수 검증과 문서 대조·후보 추출을 마친 뒤, PR 생성이 허락됐으면 worker 가 위 공통 규칙대로 PR 을 연다.
  - 인수 검증은 실행 담당이 worker 인 행만 worker 가 하고, 코디네이터인 행은 코디네이터가 한다.
- `plan` 과 `implementation` 의 "사용자에게 확인" 단계는 위 "판단이 필요할 때" 의 기준으로 바꿔 읽는다. <!-- orch-rule: skill-confirm-steps -->
  - 두 스킬은 사용자와 대화하는 세션을 전제로 하지만 worker 는 사용자에게 묻지 못한다.
  - 기술 판단은 권장안으로 진행하고, ask 대상만 `worker-ask` 로 묻는다.
- 루프를 쓰는 지시서는 `loop.stages` 에서 맡은 단계를 확인한다(기존 줄 형식은 `기능 단계:`). <!-- orch-rule: feature-stage-section -->
- 맡은 보드 항목은 지시서의 `board.id` 에서 확인한다(기존 줄 형식은 `보드 항목 id:`). <!-- orch-rule: board-item -->
- 프론트매터에 `loop.spec` 이 있으면 확인된 스펙으로 보고 technical-design 을 거쳐 plan 으로 간다. <!-- orch-rule: loop-with-spec -->
  - 기존 줄 형식 지시서의 루프 선택은 `## 할 일` 아래 첫 줄에서 확인한다.
  - 기존 설계가 있으면 그 유효성과 독립 검토(또는 생략한 이유)를 확인한다.
  - `loop.new: true` 면 spec 인터뷰부터 하고, 사용자가 확인하기 전에는 plan 과 구현을 하지 않는다.
- `loop.none` 이 있으면 spec 과 plan 없이 바로 구현한다. <!-- orch-rule: loop-none -->
  - 제품·도메인 의미와 계약을 바꾸지 않는 버그 수정, 정리·삭제, 설정 값 조정 같은 작은 일이다.
  - PR 본문에 확인한 방법과 결과, 필요한 독립 검토를 적는다.
  - 사용자 동작·권한·데이터 보존을 바꾸는 선택이 생기면 그 결정만 `--decision` 으로 묻는다.
- 기능 루프를 쓰는 PR 은 머지 전 사전 검증과 독립 리뷰를 마치고 verify 결과를 PR 본문에 적는다. <!-- orch-rule: feature-evidence -->
  - 인수 검증, 문서 대조, 독립 리뷰를 자유 형식으로 적는다. 머지 전 검사는 이 글을 읽지 않는다.
- 구현만 맡겼으면 구현 결과와 검증 증거를 코디네이터에게 넘긴다. <!-- orch-rule: implementation-only -->
  - 뒤의 검증·후보 추출·PR 생성은 지시서가 정한 담당자가 이어 간다.

### 설계 문서와 계획

- 설계와 근거 문서는 `{{DESIGN_DIR}}` 에 둔다. <!-- orch-rule: design-docs -->
- plan 하나는 PR 하나이고, 큰 일은 plan 을 나눈다. <!-- orch-rule: plan-per-pr -->
  - 계획의 보존, 삭제, 자리와 머지 전 검사는 `skills/plan/references/plan-lifecycle.md` 를 따른다.
- 설계 PR 에는 계획 폴더를 넣지 않는다. <!-- orch-rule: design-pr-no-plan -->
- 다음 worker 에게 넘길 계획은 처음부터 `.orch/data/<보드 항목 id>/plan/` 에 둔다. <!-- orch-rule: next-plan-path -->
- 세션 재시작, 계정 전환을 넘길 수 있는 일은 `plan` 으로 계획을 만든다. <!-- orch-rule: resumable-plan -->
  - 자리는 `skills/plan/references/plan-lifecycle.md` 를 따른다.
  - 끊긴 뒤 다음 worker 가 계획과 phase 커밋으로 이어받는다.
- 저장소에 `.claude/plan-overlay.md` 나 `.claude/implementation-overlay.md` 가 있으면 경로는 그 파일을 따른다. <!-- orch-rule: plan-overlay -->
- 보고에서 phase 를 가리킬 때는 계획 이름을 붙인다(`plan12-login phase 3`). <!-- orch-rule: phase-naming -->
  - 계획이 둘 이상 돌면 phase 번호만으로는 어느 계획인지 알 수 없다.

### 독립 검토

- verify, docs 검토는 worker 가 하위 에이전트 없이 직접 한다. <!-- orch-rule: review-in-worker -->
  - 검증 worker 는 구현 worker 와 다른 세션이라 그 자체로 독립 검토자다.
  - 다른 제공자의 시각이 필요하면 코디네이터가 리뷰 worker 를 따로 띄운다.
- 하위 에이전트는 서로 독립된 여러 작업을 동시에 돌릴 때와, plan 의 critic 이나 준비됨 전의 독립 리뷰처럼 스킬이 다른 에이전트의 검토를 정한 때만 쓴다. <!-- orch-rule: subagent-parallel-only -->
  - 이때는 이 규칙이 dispatch 머리말의 하위 에이전트 금지보다 앞선다.
  - 하위 에이전트에게는 쓰기 범위를 나눠 주거나 읽기 전용으로 두고, orca 호출을 금지한다.
  - Claude worker 는 하위 에이전트가 실행 중이면 턴을 끝내고, Codex worker 는 결과를 받은 뒤 턴을 끝낸다.
  - Claude worker 는 완료 알림으로 깬 뒤 남은 하위 에이전트가 있으면 다시 턴을 끝낸다. 기다리려고 status, ask, sleep 을 쓰지 않는다. 실행 중인 하위 에이전트가 없는데 턴을 끝내면 코디네이터가 깨므로 먼저 확인한다.
- 하위 에이전트는 `name` 없이 띄운다. <!-- orch-rule: subagent-unnamed -->
  - 이름을 주면 팀원으로 등록되고 tmux pane 이 없는 worker 터미널에서 실패한다.

## 스킬 개선 후보 보고

<!-- 후보를 다시 보는 때와 판정은 orch feedback --help 가 소유한다. -->
- 원인을 확인했고, 두 번 이상 났거나 작업이나 자료를 잃었고, 이미 막는 검사가 없는 스킬 개선 후보만 `orch feedback add` 로 기록한다. <!-- orch-rule: feedback-add -->
  - 하나라도 못 채우면 파일로 만들지 않고 `worker_done` 에 한 줄로만 남긴다.
- `worker_done` 에 「스킬 개선 후보 N건: <이름 목록>」 또는 「스킬 개선 후보 없음」을 적는다. <!-- orch-rule: skill-feedback -->
- 스킬 파일은 직접 고치지 않는다. <!-- orch-rule: no-skill-edit -->
  - 코디네이터가 판정해 고친다.

## 공부 후보 보고

<!-- 기준은 orch study add --help, 글 쓰기로 넘기는 순서는 orch study --help 가 소유한다. -->
- 판단을 바꾼 일반 기술 개념은 `orch study add` 로 기록하고, `worker_done` 에 후보 수와 slug 또는 「공부 후보 없음」을 적는다. <!-- orch-rule: study-candidates -->

## 지식 후보 보고

<!-- 적는 기준은 orch knowledge add --help, 세 후보의 경계는 orch knowledge --help 가 소유한다. -->
- 특정 조직, 팀, 환경에서만 맞는 절차와 사실을 알게 되면 `orch knowledge add --criteria-checked` 로 적고, `worker_done` 에 "지식 후보 N건" 또는 "지식 후보 없음"을 적는다. <!-- orch-rule: knowledge-candidates -->
  - `--criteria-checked` 는 적는 기준 두 조건을 확인했다는 표시다. 기준은 `orch knowledge add --help` 에 있다.
  - 일반 기술 개념은 공부 후보, 스킬과 orch 의 동작 문제는 스킬 개선 후보로 적는다. 한 발견이 둘에 걸리면 각 기준에 맞는 부분을 따로 적는다.
  - 출처(링크, 메일 제목, 날짜가 적힌 담당자 확인)를 `--source` 로 함께 적는다. 출처가 없으면 보류로 남고 넘기지 않는다.
  - 비밀값과 이메일 주소는 적지 않고, 사람 이름 대신 역할을 쓴다.
  - 이 저장소 문서가 원본인 사실은 `--repo-doc <문서 경로>` 를 붙여 적는다.
