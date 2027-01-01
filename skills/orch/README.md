# foreman

foreman(작업반장)은 여러 작업을 에이전트에게 나눠 맡기고, 진행을 지켜보고, PR 을 머지하고 뒷정리하는 수고를 덜어 줘요.
지금 대화하는 세션이 코디네이터가 되어 Orca worker 를 띄우고, 사용자가 정할 것만 물어요.

- **worker 가 맡는 일**: 작업마다 워크트리에서 구현하고 PR 을 열어 머지될 때까지 CI 실패, 충돌, 리뷰를 처리해요. PR 은 사용자가 허락했을 때만 열어요.
- **코디네이터가 맡는 일**: 완료 보고를 diff 와 검사로 다시 확인하고 머지 큐로 머지해요. worker 는 머지하지 않아요.
- **상주 루프가 맡는 일**: 저장소마다 하나가 돌며 질문, CI, 충돌을 확인하고 코디네이터를 깨워요. 자동 머지를 켜면 준비된 PR 을 머지 큐에 걸어요. 기다리는 동안 대화를 막지 않아요.
- **사용자가 맡는 일**: 결정이 필요한 질문에 답해요. 코디네이터가 대신 정하지 않고 권장안을 붙여 물어요.

새 기능은 스펙, 설계, 계획, 구현, 검증, 문서 정리 순서로 이어 가요. 순서와 기준은 `orch spec --help` 에 있어요.
작업마다 어떤 모델을 고르는지는 `orch routing models` 가 보여 주고, 보드를 누가 언제 고치는지는 `orch board --help` 에 있어요.
한 저장소에서 여러 코디네이터를 띄우면 한 곳이 메인을 맡고 나머지는 메인에 요청을 보내요. 보내는 방법은 `orch request send --help` 가 알려 줘요.

## 대시보드에서 작업보드 보기

`orch dashboard` 를 실행하고 터미널에 나온 주소에서 **작업보드** 탭을 열어요. 기본 주소는 `http://127.0.0.1:7788/?tab=board` 예요. 이 기기에 메인 세션이 열린 저장소를 고르면 현재 작업과 질문, 승인 대기를 볼 수 있어요. 지표에서 고른 저장소와 기간은 그대로 유지돼요.

상단의 진행 중과 대기 건수는 검색하거나 목록을 접어도 선택한 저장소 전체를 기준으로 표시해요. 각 그룹 제목에는 검색 조건에 맞는 작업 수가 보여요.

제목, 담당자나 PR 번호로 검색하고 항목을 펼치면 남은 단계와 담당 이력을 볼 수 있어요. **확인 요청문 복사**는 글을 클립보드에 담기만 해요. 질문 답변과 승인은 기존 도구에서 해 주세요. 이슈 계획이 있으면 새 창에서 열 수 있어요. 주소는 한 번만 쓸 수 있고 5분이 지나면 만료돼요. 새로고침하면 새 주소를 받아요.

## 이럴 때 쓴다

- 기능 요청이나 스펙을 구현, 검증, 문서 정리까지 이어서 완료하고 싶어요
- 지금 연 저장소가 아닌 곳의 파일을 고치고 커밋해야 해요
- 현재 저장소에서 구현부터 PR, 머지까지 가는 독립적이고 큰 작업이 있어요
- 여러 작업을 worker 여럿에게 나눠 맡기고, Orca 화면에서 어느 worker 가 어느 워크트리에서 무엇을 하는지 보고 싶어요
- 준비된 PR 여러 개를 차례로 머지하고 뒷정리까지 끝내고 싶어요

"worker 띄워", "병렬로 맡겨", "머지 큐", "PR 머지하고 정리" 처럼 말하거나 `/fos-skills:foreman` 으로 부르면 이 스킬이 떠요. 기존 `/fos-skills:orch` 호출과 인자도 이어 받아요.

## 사용 예시

작업 내용, PR 번호, 에이전트 배정은 예시예요.

```text
나:   결제 취소 API 와 알림 설정 화면을 병렬로 맡겨 줘. PR 까지 열어도 돼

스킬: 코드를 확인했습니다. 부분 취소의 수수료 처리는 정해 주셔야 합니다.
        결정: 부분 취소 수수료
        - 취소 금액에 비례해 돌려준다
        - 돌려주지 않는다
        권장: 비례해 돌려준다. 전액 취소가 이미 그렇게 처리한다

나:   권장대로

스킬: 지시서 검사를 통과해 worker 둘을 띄웠습니다.
        결제 취소 API     Claude   feat/partial-cancel
        알림 설정 화면     Codex    feat/notify-settings
      PR 이 준비되면 diff 를 읽고 CI 결과를 확인하며, CI 밖 검사만 다시 돌립니다.

      (worker 가 #512, #513 준비됨을 보낸다)

스킬: 두 PR 의 diff 와 CI 결과를 확인하고 머지 큐로 머지했습니다.
        배포    성공
        정리    워크트리 2개, 로컬과 원격 브랜치, worker 터미널, 지시서를 지웠습니다
      열린 PR #520 이 이번 머지로 base 와 충돌해, 그 PR 을 만든 worker 에게 base 를 합치라고 보냈습니다.
```

## 받는 것

- 띄우기 전에 담당 경로 겹침과 금지 문구를 검사한 지시서. 저장소 공통 지시서 하나와 worker 마다 범위, 완료 기준, 브랜치, 허락 범위를 적은 파일이에요
- 사용자가 정할 결정. 배경과 권장안이 붙어 올라와요
- 머지된 PR. 체크, 미해결 리뷰 스레드, 원격 HEAD 를 확인한 뒤 머지 큐가 차례로 머지해요
- 머지 뒤 정리된 작업 공간. 워크트리, 로컬과 원격 브랜치, worker 터미널과 dispatch, 그 작업만의 지시서가 남지 않아요
- 머지 커밋이 든 배포의 성공 확인. 저장소에 설정이 있으면 업무 완료 처리와 진행 보드 done 까지 해요
- 이번 머지로 base 와 충돌하게 된 열린 PR 의 목록. 그 PR 을 만든 worker 에게 base 를 합치라고 알려요
- worker 들이 적은 스킬 개선 후보 목록. 보드에서 `f` 를 누르면 후보를 모아 반영할지 정하는 요청문이 채워져요

## 준비

foreman 이 쓰는 명령은 `orch` 이고, 설정과 작업 기록은 저장소의 `.orch/` 폴더에 있어요.

1. Orca 앱과 `orca` CLI, Git, Node.js 24 이상, GitHub CLI(`gh`)를 준비해요. Orca 터미널에서 아래 명령이 실행되는지 확인해요. `gh` 에 로그인해야 PR 상태를 읽고 머지할 수 있어요. `gh auth status` 에서 로그인이 필요하다고 나오면 `gh auth login` 으로 로그인해요. [Orca 공식 다운로드](https://orca.dev/download)

   ```bash
   orca --version
   git --version
   node --version
   gh auth status
   ```

2. [플러그인을 설치](../../README.md#설치하기)하고 Orca 에서 작업할 Git 저장소를 열어요. PR 을 열고 머지할 작업이라면 `origin` 이 GitHub 저장소를 가리키고 계정에 필요한 권한이 있어야 해요.
3. 그 저장소에서 Claude Code 세션을 새로 열고 `/fos-skills:foreman` 으로 처음 설정을 도와 달라고 하세요. 터미널에서도 `orch` 를 쓰려면 foreman 에 `orch doctor install-cli` 를 실행해 달라고 하세요. `~/.local/bin` 이 새 터미널의 `PATH` 에 없으면 `orch doctor` 가 보여 주는 셸 설정을 적용해요. 새 Orca 터미널에서 `command -v orch` 로 확인해요.
4. foreman 에게 `orch init` 으로 저장소를 설정해 달라고 하세요. 제안받은 기준 브랜치, 검증 명령, 필수 CI 체크를 확인해요. 코드 포맷 명령이 없으면 없다고 알려 주세요. 설정이 끝나면 `/fos-skills:foreman` 으로 첫 작업을 요청해요.

CI 가 없는 저장소에서도 머지하려면 `.orch/config.json` 에서 `queue.allow_no_checks` 를 켜요. 필수 체크 이름을 설정해 두면 그 체크가 나타날 때까지 기다려요. 같은 컴퓨터의 무거운 검사를 대기열로 돌릴 때는 `perl` 이 PATH 에 있어야 해요.

설정 파일은 저장소의 `.orch/` 아래에 둬요. `config.json` 은 머지와 배포 조건을, `overlay.md` 는 저장소만의 작업 규칙을 담아요. 배포 뒤 업무 완료처럼 별도 동작이 필요하면 `hooks/` 아래에 이벤트 스크립트를 둬요.

## 설정한 저장소의 예

모듈이 여러 개인 Gradle 저장소에서 실제로 쓰는 설정과 흐름이에요. 저장소, 모듈, 업무 번호, PR 번호는 바꿨어요.

`.orch/config.json` 발췌:

```json
{
  "finish": {
    "base_branch": "develop",
    "deploy_workflow": "cd-dev.yml",
    "deploy_branch": "develop",
    "task_pattern": "^#SHOP/([0-9]+)",
    "board": ".orch/board.json",
    "specs_dir": ".orch/specs"
  },
  "queue": {
    "required": ["backend", "frontend"],
    "method": "merge",
    "require_up_to_date": true,
    "up_to_date_when": "overlap",
    "shared_paths": ["^modules/common/", "^build\\.gradle\\.kts$"],
    "shared_groups": { "ci": "^\\.github/workflows/" },
    "unit_prefix": "modules/",
    "auto_merge": true,
    "auto_review": { "review_checks": ["claude-review"] }
  },
  "pipeline": {
    "refresh_slots": 1
  },
  "migrations": {
    "dirs": { "order-api": "modules/order-api/src/main/resources/db/migration" },
    "before": { "order-api": ".orch/bin/backup-db.sh order pre-auto" }
  }
}
```

| 설정 | 바뀌는 동작 |
| --- | --- |
| `finish.deploy_workflow`, `deploy_branch` | 머지 뒤 `develop` 의 dev 배포가 성공할 때까지 기다린 다음 업무와 보드를 마무리해요 |
| `queue.auto_merge`, `auto_review` | 필수 체크가 통과하고, 미해결 스레드가 없고, 지금 HEAD 에 리뷰 체크(`review_checks`) success 나 믿는 봇의 영수증이 있는 PR 을 상주 루프가 스스로 머지 큐에 걸어요. 리뷰 결과가 없으면 걸지 않고 알려요. 설정 예시는 `orch config show --all queue.auto_review` 가 보여요 |
| `queue.up_to_date_when: overlap` | 앞 PR 과 바꾼 모듈이 겹치지 않으면 base 를 다시 합치지 않고 바로 머지해요. 겹침은 아래 두 값으로 넓혀요 |
| `queue.shared_paths` | PR 과 base 가운데 한쪽만 바꿔도 겹친 것으로 봐요. 공용 모듈, 루트 빌드 파일, 계약처럼 한쪽만 바꿔도 다른 모듈이 깨질 수 있는 경로를 적어요 |
| `queue.shared_groups` | PR 과 base 가 같은 묶음을 함께 바꿨을 때만 겹친 것으로 봐요. CI 설정, 순번이 겹치는 마이그레이션을 적어요. base 에 push CI 가 없으면 이 경로도 `shared_paths` 에 적어요 |
| `queue.batch` | 켜면 겹치지 않는 PR 을 네 개까지 묶어 CI 한 번으로 함께 머지할 수 있어요. 켜는 법은 [머지 큐 흐름](../../docs/features/merge/merge-readiness/flow.md#여러-pr-을-ci-한-번으로-머지할-때)에 있어요 |
| `pipeline.refresh_slots` | 상주 루프가 뒤처진 PR 에 base 를 머지 차례 전에 미리 합쳐 CI 를 함께 돌려요. 값은 동시에 도는 최신화의 상한이라 CI runner 수보다 작게 둬요. 머지는 머지 큐가 하나씩 해요 |
| `pipeline.fragment_prs` | 공통 지침 조각의 사본이 낡으면 상주 루프가 표지 사이만 바꾼 PR 을 열고, 원본이 또 바뀌면 그 PR 을 갱신해요. 기본은 꺼져 있고, 메인이 머지까지 맡은 저장소에서만 켜요. 직접 고친 사본은 바꾸지 않아요 |
| `migrations.dirs`, `before` | 마이그레이션이 든 PR 은 번호 순서를 지켜 머지하고, 머지 직전에 그 모듈의 DB 를 백업해요 |

`.orch/overlay.md` 에는 검증 명령(`./gradlew :<모듈>:build` 와 통합 테스트), 마이그레이션 파일을 고치지 않는 규칙, CI runner 장애 대응처럼 설정 값으로 적을 수 없는 절차를 둬요.
`.orch/hooks/after-deploy.ts` 는 dev 배포가 끝나면 업무 상태를 바꾸고 태그를 달아요.
키 전체와 뜻은 `orch config show --all` 이 보여요.

이렇게 설정하면 worker 를 띄운 뒤에는 코디네이터에게 알릴 일이 있을 때만 대화가 이어져요.

```text
나:   주문 이력 조회 API 와 정산 내역 화면을 맡겨 줘. PR 까지 열어도 돼

스킬: worker 둘을 띄웠습니다.
        주문 이력 조회 API   Claude   feature/SHOP/118-order-history
        정산 내역 화면       Codex    feature/SHOP/121-settlement-view

      (worker 가 마이그레이션 번호를 예약하고 PR #301, #302 를 연다.
       #302 의 frontend 체크가 실패하자 그 worker 가 고쳐 다시 올린다)

스킬: 상주 루프가 두 PR 을 머지했습니다.
        #301   order-api 마이그레이션이 있어 머지 직전에 DB 를 백업했습니다
        #302   #301 과 모듈이 겹치지 않아 base 를 다시 합치지 않고 머지했습니다
        배포    dev 성공
        업무    SHOP/118, SHOP/121 상태를 바꾸고 DEV 태그를 달았습니다
        보드    두 항목 done
        정리    워크트리, 브랜치, worker 터미널, 지시서를 지웠습니다
```

진행 상황은 [`/board` 창](../../extensions/work-board/README.md)에서 볼 수 있어요.

## 함께 쓰는 스킬

- orca 명령 문법과 worker lifecycle 은 Orca 의 `orchestration` 스킬이 맡아요
- 감독 없이 작업을 통째로 넘기는 handoff 는 `orca-cli` 가 맡아요
- 결과만 받으면 되는 짧은 조사, 판정, 리뷰는 이 스킬 대신 하위 에이전트에게 맡겨요
- 기능의 결정과 설계는 `spec` 이 사용자를 인터뷰해 확정해요. worker 가 spec 을 돌리면 코디네이터가 질문과 확인을 사용자에게 중계해요
- PR 에 달린 리뷰를 반영하고 회신하는 일은 `pr-review` 가 맡아요
