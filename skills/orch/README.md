# orch

사용자가 맡긴 일을 Orca worker 에게 나눠 맡기고, 사용자가 정할 것만 묻고, PR 머지와 흔적 정리까지 코디네이터가 책임진다.
새 기능은 [기능 단위 개발 루프](references/feature-loop.md)로 스펙부터 구현, 독립 검증, 문서 정리까지 단계를 이어 가며, 단계 하나를 worker 한 번이 맡는다.
구현 결함은 구현으로, 계약 누락은 스펙으로 돌려보낸다.
코디네이터 세션이 Orca worker 를 띄워 PR 이 머지될 때까지 맡기고, worker 가 보고한 완료를 diff 와 검사로 다시 확인한 뒤 머지 큐로 머지한다.
머지가 끝나면 워크트리, 로컬과 원격 브랜치, worker 터미널, 끝난 지시서를 지우고 배포 성공을 기다린 뒤 업무와 진행 보드를 마무리한다.
진행 보드는 worker 를 띄울 때 항목을 만들고, 루프가 PR 연결과 머지를 반영하며 결정이 바뀌면 코디네이터를 깨운다. [갱신 담당 표](references/board.md#갱신-담당)에서 자동 반영과 코디네이터가 할 일을 볼 수 있다.
기다리는 동안에는 저장소마다 상주 루프 하나가 질문 확인, 정리, 내 PR 의 CI 감시, 충돌 PR 알림을 맡고, 코디네이터는 Orca 메시지로 깨어난다. 별도 대기 프로세스는 두지 않는다. 옛 대기 명령은 안내 후 끝나며, 남은 프로세스는 doctor 의 WAITER-LEFT 안내로 정리한다.

메인이 있는 저장소의 쓰기 명령은 그 메인 Run 이 맡는다. 다른 Run 은 요청을 보내거나, 이유를 적은 `--not-main` 옵션으로 우회하고 기록과 알림을 남긴다. 기존 worker 를 마치는 예외와 막혔을 때 할 일은 [메인 코디네이터와 요청](references/requests.md)을 따른다.

머지는 코디네이터만 한다. worker 의 워크트리에는 `gh pr merge` 를 막는 권한 규칙이 들어간다.
코디네이터도 머지 큐로만 머지한다. Claude 세션에서 `gh pr merge` 를 직접 부르면 훅이 막고 `orch queue merge` 를 안내한다.
worker 의 워크트리에는 한국어 문서의 금지어를 커밋 전에 막는 git 훅도 걸린다. Claude 와 Codex worker 가 같은 검사를 받는다.
Claude worker 에게는 지시서와 지시서가 가리킨 로컬 참조 파일을 워크트리 안에 복사해 넘긴다. 작업 폴더 밖을 읽는 확인 창이 worker 를 멈추지 않는다.
Codex worker 는 띄우거나 재개하기 전에 지금 계정이 지시서의 모델과 effort 를 쓸 수 있는지 확인한다. 시작 직후 실패하는 일을 줄인다.
저장소를 탐색해야 하는 구현에는 Grok 도 후보다. 작업 종류별 후보와 사용 한도에 따른 선택 기준은 [worker 모델 선택](references/agent-selection.md#모델) 에 있다.
PR 생성은 사용자가 미리 허락한 경우에만 worker 에게 맡기고, 사용자가 정할 질문은 코디네이터가 대신 답하지 않고 권장안을 붙여 사용자에게 올린다.

## 이럴 때 쓴다

- 기능 요청이나 스펙을 구현, 검증, 문서 정리까지 이어서 완료하고 싶다
- 지금 연 저장소가 아닌 곳의 파일을 고치고 커밋해야 한다
- 현재 저장소에서 구현부터 PR, 머지까지 가는 독립적이고 큰 작업이 있다
- 여러 작업을 worker 여럿에게 나눠 맡기고, Orca 화면에서 어느 worker 가 어느 워크트리에서 무엇을 하는지 보고 싶다
- 준비된 PR 여러 개를 차례로 머지하고 뒷정리까지 끝내고 싶다

"worker 띄워", "병렬로 맡겨", "머지 큐", "PR 머지하고 정리" 처럼 말하거나 `/orch` 로 부르면 이 스킬이 뜬다.

## 사용 예시

작업 내용, PR 번호, 에이전트 배정은 예시다.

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

**worker 에게 CI 를 기다리게 할 때** `orch worker send` 로 기다리라는 메시지를 보내면서 `--hold "CI 통과"` 를 함께 적는다. 다음 지시를 보낼 때까지 루프가 그 worker 에게 재촉하지 않는다. [대기 지시 보내기](references/replying.md)

## 받는 것

- 띄우기 전에 담당 경로 겹침과 금지 문구를 검사한 지시서. 저장소 공통 지시서 하나와 worker 마다 범위, 완료 기준, 브랜치, 허락 범위를 적은 파일이다
- 사용자가 정할 결정. 배경과 권장안이 붙어 올라온다
- 머지된 PR. 체크, 미해결 리뷰 스레드, 원격 HEAD 를 확인한 뒤 머지 큐가 차례로 머지한다
- 머지 뒤 정리된 작업 공간. 워크트리, 로컬과 원격 브랜치, worker 터미널과 dispatch, 그 작업만의 지시서가 남지 않는다
- 머지 커밋이 든 배포의 성공 확인. 저장소에 설정이 있으면 업무 완료 처리와 진행 보드 done 까지 한다
- 이번 머지로 base 와 충돌하게 된 열린 PR 의 목록. 그 PR 을 만든 worker 에게 base 를 합치라고 알린다
- 스킬 개선 후보를 모아 본 목록. worker 가 `orch feedback add` 로 적은 후보를 `orch feedback collect` 가 등록된 저장소 전체에서 모으고, 반영하거나 기각한 결과는 `orch feedback notify` 가 원래 저장소에 알린다. 보드의 `f` 단축키가 이 순서의 요청문을 채운다

## 준비

- Orca 앱과 `orca` CLI 가 필요하다. worker 는 Orca orchestration 으로 띄운다
- PATH 에 node 24 이상이 있어야 한다. node 가 낮으면 스킬을 열 때 `NODE-TOO-OLD` 로 알린다
- `gh` 에 로그인돼 있어야 PR 을 확인하고 머지한다
- CI 가 없는 저장소에서 머지하려면 `.orch/config.json` 의 `queue.allow_no_checks` 를 켠다. 필수 체크 이름을 설정해 두면 해당 체크가 나타날 때까지 기다린다
- 같은 PC 의 무거운 검사를 대기열로 돌리는 `heavy-slot` 은 perl 이 PATH 에 있어야 한다
- 스킬을 열 때 설치본이 원본 main 보다 낡았으면 갱신 명령을 보여 준다
- 저장소마다 다른 기준 브랜치, 검증 명령, 머지 조건은 `<저장소>/.orch/overlay.md` 에, 배포 워크플로와 보드 위치는 `.orch/config.json` 에, 업무 완료 같은 저장소 고유 동작은 `.orch/hooks/<이벤트>.ts` 에 둔다. 없으면 기본값으로 동작한다

## 설정한 저장소의 예

모듈이 여러 개인 Gradle 저장소에서 실제로 쓰는 설정과 흐름이다. 저장소, 모듈, 업무 번호, PR 번호는 바꿨다.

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
| `finish.deploy_workflow`, `deploy_branch` | 머지 뒤 `develop` 의 dev 배포가 성공할 때까지 기다린 다음 업무와 보드를 마무리한다 |
| `queue.auto_merge`, `auto_review` | 필수 체크가 통과하고, 미해결 스레드가 없고, 지금 HEAD 에 리뷰 체크(`review_checks`) success 나 믿는 봇의 영수증이 있는 PR 을 상주 루프가 스스로 머지 큐에 건다. 리뷰 댓글의 문구로는 정하지 않는다. 리뷰 결과가 없으면 걸지 않고 `AUTO-MERGE-NO-REVIEW` 로 알린다. 설정 예시는 [`references/overlay.md`](references/overlay.md) 의 "자동 머지 리뷰 조건" 에 있다 |
| `queue.up_to_date_when: overlap` | 앞 PR 과 바꾼 모듈이 겹치지 않으면 base 를 다시 합치지 않고 바로 머지한다. `shared_paths` 를 건드린 PR 은 늘 겹친 것으로 본다 |
| `pipeline.refresh_slots` | 상주 루프가 뒤처진 PR 에 base 를 머지 차례 전에 미리 합쳐 CI 를 함께 돌린다. 값은 동시에 도는 최신화의 상한이라 CI runner 수보다 작게 둔다. 머지는 머지 큐가 하나씩 한다 |
| `migrations.dirs`, `before` | 마이그레이션이 든 PR 은 번호 순서를 지켜 머지하고, 머지 직전에 그 모듈의 DB 를 백업한다 |

`.orch/overlay.md` 에는 검증 명령(`./gradlew :<모듈>:build` 와 통합 테스트), 마이그레이션 파일을 고치지 않는 규칙, CI runner 장애 대응처럼 설정 값으로 적을 수 없는 절차를 둔다.
`.orch/hooks/after-deploy.ts` 는 dev 배포가 끝나면 업무 상태를 바꾸고 태그를 단다.
키 전체는 [`references/overlay.md`](references/overlay.md) 가 소유한다.

이렇게 설정하면 worker 를 띄운 뒤에는 코디네이터에게 알릴 일이 있을 때만 대화가 이어진다.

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

[`/board` 창 예시](../../extensions/work-board/README.md#work-board)

## 함께 쓰는 스킬

- orca 명령 문법과 worker lifecycle 은 Orca 의 `orchestration` 스킬이 맡는다
- 감독 없이 작업을 통째로 넘기는 handoff 는 `orca-cli` 가 맡는다
- 결과만 받으면 되는 짧은 조사, 판정, 리뷰는 이 스킬 대신 하위 에이전트에게 맡긴다
- 기능의 결정과 설계는 `spec` 이 사용자를 인터뷰해 확정한다. worker 가 spec 을 돌리면 코디네이터가 질문과 확인을 사용자에게 중계한다
- 미해결 리뷰 스레드 세기와 리뷰 회신은 `review-fix` 의 스크립트를 쓴다

## 코드 구조와 동작 보존 검사

입력 값으로 결과를 정하는 함수는 `scripts/core/`, 파일, 프로세스, 외부 명령을 다루는 함수는 `scripts/lib/` 와 명령 파일에 둔다.
기존 lib import 경로는 계속 쓸 수 있다. 선택 이유는 [ADR-028](../../docs/adr/028-orch-core-layer.md), 허용 의존과 금지 접근은 [경계 검사](tests/structure/core-boundary.spec.ts)가 소유한다.

구조를 고친 뒤에는 바꾼 함수의 테스트와 함께 아래 검사를 실행한다. `core-values.spec.ts` 는 가짜 실행 파일 없이 값만으로 확인한다.

```bash
node scripts/run-tests.ts skills/orch/tests/structure/core-boundary.spec.ts skills/orch/tests/structure/core-dedup.spec.ts skills/orch/scripts/core/core-values.spec.ts
node skills/orch/tests/fixtures/golden-run.ts
```

테스트는 확인하는 스크립트 바로 옆에 `<이름>.spec.ts` 로 둔다. 대상이 하나가 아닌 구조 검사는 `tests/structure/`, 진입점 테스트는 `tests/cli/`, 도우미는 `tests/helpers/` 에 둔다. 자리 규칙 표는 [기여 안내](../../docs/contributing.md)의 orch 테스트 자리 절에 있다.

명령은 저장소 루트에서 실행한다. 고정 입력 실행기는 임시 폴더에서 루프 틱, 머지 큐, 정리를 실행하고 출력과 종료 뒤 상태를 기록과 비교한다.
시계와 캐시 식별자는 실행 전에 고정하고, 비교할 때는 임시 경로와 pid 만 바꾼다. 기록은 `tests/golden/` 에 있다.
루프 틱이 Run 마다 번갈아 도는 순서는 `tests/loop-order/` 기록이 따로 본다. `node skills/orch/tests/fixtures/loop-order-run.ts` 로 비교한다.
`--record` 는 새 기준을 만들 때만 쓴다. 구조만 고치는 PR 은 기존 기록과 테스트 기대값을 유지한다.
