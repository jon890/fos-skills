# 0. 시작 점검의 doctor 출력 줄

`orch doctor` 는 스킬을 열 때 설치본, 실행 환경, 저장소 설정, 상주 루프를 점검한다.
비교 방법과 출력 줄 전체는 `scripts/doctor/orch-doctor.ts` 머리 주석이 소유한다. 이 문서는 줄마다 코디네이터가 할 일만 적는다.
표에 없는 줄은 그 줄의 안내를 따른다.

## 설치본과 실행 환경

| 줄 | 할 일 |
| --- | --- |
| `STALE` | 출력의 갱신 명령을 사용자에게 보인다 |
| `SKIP-VERSION` | 원본과 비교하지 못했다는 알림이다. 그대로 진행한다 |
| `MISSING` | 문서가 부르는 스크립트가 설치본에 없다. 그 단계를 건너뛰지 않고 갱신한 뒤에도 없으면 사용자에게 알린다 |
| `NODE-TOO-OLD` | 이 스킬의 명령이 돌지 않는다. node 24 이상을 PATH 에 둔 뒤 다시 점검한다 |
| `CLI-MISSING`, `CLI-STALE` | 다음 줄의 `orch doctor install-cli` 를 한 번 돌린다 |
| `CLI-CONFLICT`, `CLI-NOT-ON-PATH` | 사용자에게 알린다. `CLI-CONFLICT` 는 다른 `orch` 가 있어 덮지 않았다는 뜻이다 |
| `PLUGIN-PATH-MISSING <플러그인> <scope> <경로>` | 설치 기록이 가리키는 폴더가 없어 그 플러그인이 로드되지 않았다. 다른 플러그인의 스킬과 명령이 빠졌을 수 있으니 다음 줄들의 안내를 사용자에게 보인다. doctor 는 설치 기록을 고치지 않는다 |
| `ORCA-SHAPE worker-list <키>` | Orca 출력 형식이 바뀌어 orch 가 읽는 키가 없다. worker 판정과 정리가 빈 값으로 엇나가므로 orch 를 갱신하고, 최신에도 나오면 사용자에게 알린다 |
| `UNATTENDED` | 사람 없는 인스턴스다. [사람 없는 인스턴스의 코디네이터](unattended.md)를 먼저 읽는다 |

## 저장소 설정

| 줄 | 할 일 |
| --- | --- |
| `UNKNOWN-HOOK` | 작업 디렉터리 저장소의 핸들러 경고다. 진행을 막지 않는다 |
| `INVALID-CONFIG <경로> <이유>` | `config.json` 의 그 경로에 고칠 곳이 있다. 이유별 조치는 [`hooks.md`](hooks.md) 의 줄 표가 소유한다 |
| `REVIEW-CI-UNSET` | `.github/workflows` 에 리뷰 워크플로가 있는데 `queue.auto_review` 가 비어 있다. 진행을 막지 않는다. 출력의 `orch init` 이나 `orch config set queue.auto_review` 로 `review_checks` 를 두고, [완료 검증](verification.md) 의 「리뷰는 설정한 결과로 본다」 를 따른다 |
| `INTEGRATION-MODULE-NOT-FOUND` | `queue.integration_tests` 에 출력된 모듈 이름이나 `paths` 를 고친다 |
| `NO-CI-REPO` | 추적하는 `.github/workflows` 워크플로가 없고 `queue.allow_no_checks` 와 `queue.required` 가 모두 비어 있다. 머지 큐가 `PR 에 CI 체크가 하나도 없다` 로 멈추고 worker 는 CI 통과를 확인할 수 없다. 진행을 막지 않는다. 원격 CI 가 없는 저장소면 출력의 `orch config set queue.allow_no_checks true --json` 으로 켜고, 지시서의 완료 기준과 worker 검증을 로컬 검증으로 쓴다. 외부 CI 를 쓰는 저장소는 `queue.required` 에 체크 이름을 둔다 |
| `ADR-RESERVE-MISSING` | ADR 색인이나 번호 붙은 `docs/adr` 파일이 있는데 번호 예약 폴더 설정이 없다. 다음 줄의 명령은 오버레이의 ADR 폴더와 저장소에서 찾은 `docs/adr` 폴더를 모두 `adr.dirs` 에 넣는다. 키가 이미 있으면 `-2` 부터 비는 번호를 붙여 폴더를 빼지 않는다. 찾은 폴더가 없으면 `{"docs":"docs/adr"}` 만 권한다. 진행을 막지 않는다 |
| `FRAGMENT-STALE`, `FRAGMENT-INVALID` | [저장소 공통 지침 조각](shared-fragments.md)을 따른다. 새 조각을 도입할 때도 같다 |
| `OLD-CALL`, `DIRECT-PATH` | 그 저장소의 오버레이, 공통 지시서, 핸들러가 옛 꼴로 orch 를 부른다. 진행을 막지 않으니 다음 줄의 새 꼴로 그 저장소 worker 에게 고치게 한다 |
| `OLD-BOARD` | 옛 위치의 보드다. 보드를 쓰는 세션을 멈춘 뒤 안내한 새 경로로 직접 옮기고, `finish.board` 가 옛 경로를 적었으면 그 값을 새 경로로 바꾼다. 다른 저장소나 홈의 공유 보드를 가리키는 키를 지우면 이 저장소의 보드를 읽게 된다 |
| `SSH-SOCKET-STALE <워크트리> <옛 경로>` | orch 가 기록한 소켓 경로를 찾지 못했다. 에이전트에 연결된 셸에서 `orch doctor --apply` 를 실행하거나 `orch loop start` 로 갱신한다 |
| `SSH-SOCKET-UPDATED <워크트리> <새 경로>` | 워크트리 소켓을 현재 `SSH_AUTH_SOCK` 으로 갱신했다 |
| `SSH-SOCKET-UPDATE-FAIL <워크트리> <이유>` | 갱신에 실패했다. 출력에 나온 Git 설정 오류를 확인한 뒤 `orch doctor --apply` 를 다시 실행한다 |

## 상주 루프

| 줄 | 할 일 |
| --- | --- |
| `LOOP-STALE` | 루프가 스스로 다시 뜨기를 기다리는 중이거나 이 기능 전 번들의 루프다. 오래 남으면 안내된 stop, start 명령으로 다시 시작한다 |
| `LOOP-UPDATE-FAIL`(받은 알림) | 안내된 stop, start 명령으로 다시 시작한다 |
| 다른 Run 의 `LOOP-STALE` | 명령 대신 안내된 `request send` 로 그 Run 에 알린다([플러그인을 갱신한 뒤](waiting.md#플러그인을-갱신한-뒤)) |
| `UNANSWERED <id>` | worker 질문에 답한다. 답할 곳이 없으면 `orch question close <id> --reason <이유>` 로 닫는다 |
| `WAITER-LEFT` | 옛 대기 프로세스가 남았다. [`waiting.md`](waiting.md) 의 「상태 확인과 옛 명령」 대로 끝낸다 |
| `RUN-UNBOUND <Run>` | 앞 Run 을 이어받을 세션이면 안내된 명령으로 묶는다. Run 이 사라졌으면 `run-create` 뒤 루프를 시작한다. 조회 실패는 `RUN-LOOKUP-UNKNOWN` 으로 알린다 |
| `RUN-REBOUND <Run>`(세션 시작 알림) | 그 Run 의 코디네이터 터미널이 비었거나 죽어 자동으로 다시 묶였다. 살아 있는 worker 는 막지 않고, 이 터미널이 worker 거나 확인에 실패하면 묶지 않는다. 루프가 꺼졌으면 `orch loop start` 로 시작한다 |

## 후보 알림

| 줄 | 할 일 |
| --- | --- |
| `FEEDBACK-OPEN <개수> <폴더>` | 다시 보지 않은 스킬 개선 후보가 있다. 그날 안에 [`feedback-review.md`](feedback-review.md) 대로 판정한다 |
| `FEEDBACK-OPEN-DELEGATED <개수> reviewer=<담당>` | 지정한 담당이 판정한다. 코디네이터는 [`feedback-review.md`](feedback-review.md#주기) 에 따라 `orch request send` 로 들어온 반영 요청을 PR 로 처리하고, core 스킬에 반영한 뒤 `orch feedback notify` 로 알린다 |
| `FEEDBACK-NOTICE` | 이 저장소에 온 반영, 기각 결과다. doctor 가 이 줄을 보인 뒤 후보 파일을 휴지통으로 옮긴다 |
| `NIGHT-LOG <날짜,...> [지식묶음]` | 밤사이 기록이나 지식 묶음 할 일이 있다. 다른 일보다 먼저 다음 줄의 `orch night morning` 을 돌리고 [`night-log.md`](night-log.md) 대로 보고한다 |
| `NIGHT-BROKEN <경로> <이유>` | 꼴이 깨졌거나 읽지 못한 밤사이 기록이다. 옮기지 않고 남는다. 경로와 이유를 사용자에게 알린다 |
| `STUDY-OPEN <개수> <폴더>` | 글로 쓰지도 빼지도 않은 공부 후보가 있다. "고를 공부 후보 N개가 그 폴더에 있다" 로 알리기만 하고 고르라고 재촉하지 않는다 |
