# work-board: 보드 저장소를 한 잠금 안의 트랜잭션으로 깊게 만든다

확인: 2026-12-13

## 목표

orch 가 보드를 고칠 때 명령마다 board.ts 를 프로세스로 띄우는 구조를, 프로세스 안에서 import 해 쓰는 보드 저장소 모듈로 바꾼다. 항목 여럿의 변경이 전부 반영되거나 하나도 반영되지 않게 하고, 오래된 쓰기를 한국어 오류 문구가 아니라 구조로 막는다. 테스트가 board.ts 를 수백 번 띄우는 비용도 함께 없앤다.

- 배경(사용자 2026-12-13): "fos-skills 의 테스트가 900초는 너무 느리다". 구조 검토(improve-codebase-architecture)에서 이 후보를 첫째로 골랐다.
- 사용자에게 보이는 동작(보드 창, `orch board` 명령, board.ts CLI 의 출력)은 바뀌지 않는다.

## 조사한 사실

2026-12-13, 보드 쓰기를 트랜잭션으로 바꾸기 전에 조사했다. 아래 표는 그때의 사실이고, "지금은" 이라고 적지 않은 파일 경로도 그때의 것이다. 바꾼 뒤의 구조는 [설계](design.md)를 본다.

| 대상 | 사실 | 근거 |
| --- | --- | --- |
| 쓰기 호출 | orch 22개 파일이 board.ts 를 자식 프로세스로 띄워 썼다. `BOARD_BIN` 덮어쓰기를 읽는 곳이 27곳이었다 | `skills/orch/scripts/lib/board-file.ts`, `git grep BOARD_BIN` |
| 부분 반영 | board-sync 는 항목마다 명령 여럿을 따로 돌려, 2번이 실패하면 1번만 반영됐다. 설계 문서가 이를 받아들인 동작으로 적었다 | `board/board-sync.ts` 의 `main`, `docs/features/board/orch-board-cli/design.md` 의 "실패와 일관성" |
| 오래된 쓰기 판정 | 거절을 stderr 의 한국어 문구로 알아봤다 | `lib/board-file.ts` 의 `staleBoardWrite` |
| 쓰기 핵심 | `apply` 는 메모리의 보드를 바꾸지만 stdout, stderr 에 직접 쓰고, 내보내지 않은 `Refused` 로 실패를 알렸다. 파일 I/O 는 없었다 | `extensions/work-board/bin/board.ts` 의 `Refused`, `apply`(지금은 `modules/work-board/ops.ts`) |
| import 안전 | 명령은 `import.meta.main` 안에서만 돈다 | `board.ts` 의 `import.meta.main` 블록 |
| 읽기 두 벌 | orch 의 `readBoard` 는 단계 줄을 그대로 두었고, board.ts 의 `normalizeItem` 은 `{text, done}` 으로 바꿨다 | `skills/orch/scripts/lib/board.ts` 의 `readBoard`, `extensions/work-board/bin/board.ts` 의 `normalizeItem`(지금은 `modules/work-board/ops.ts`) |
| CLI 사용자 | 코디네이터와 사람이 `board.ts mark`, `set`, `detail-edit` 을 직접 치고, 설치 테스트가 `--help` 를 본다. 보드 창은 읽기만 한다 | `extensions/work-board/hooks/register.js` 의 `DECIDE_PROMPT`, `scripts/repo-checks/test-plugin-install.ts` 의 `check` |
| 테스트 비용 | `orch-loop-step-ready.spec.ts` 한 파일에서 board.ts 160번, board-sync 41번, board-follow 41번을 띄웠다 | 2026-12-13 `NODE_OPTIONS=--import` 측정 |
| 배포 | orch 와 work-board 는 같은 플러그인으로 같은 커밋에 묶여 나간다 | [ADR-006](../../../adr/006-work-board-in-plugin.md), [ADR-022](../../../adr/022-extension-directory-layout.md) |

## 범위

이번 범위:
- `modules/work-board/` 의 보드 저장소 모듈과, 그 위의 CLI adapter 로 바뀐 board.ts
- orch 의 보드 쓰기 호출부와 읽기 호출부를 저장소 모듈로 옮기기
- 새 ADR 과 루트 `GLOSSARY.md`

범위 밖:
- 보드 창(register.js)의 잠금 구현과 읽기
- board.json 의 형식
- 다른 프로세스 호출(gh, git, 명령끼리의 spawn)의 구조. 구조 검토의 다른 후보다

## 요구사항과 인수 조건

| ID | 요구사항 | 관측할 인수 조건 |
| --- | --- | --- |
| REQ1 | 여러 동작을 한 트랜잭션으로 넘기면 전부 반영되거나 하나도 반영되지 않는다 | 동작 여러 개를 한 트랜잭션으로 넘겼을 때 하나가 거절되면 보드 파일이 바뀌지 않는다. |
| REQ2 | 트랜잭션은 오래된 쓰기를 구조로 막는다 | 트랜잭션 중 다른 프로세스가 보드를 바꾸면, 저장소는 잠금 안에서 바뀐 보드로 함수를 다시 계산하고 그 결과를 저장한다. 오래된 쓰기가 생기지 않는다. |
| REQ3 | board.ts CLI 의 사용자 동작은 그대로다 | board.ts CLI 의 출력과 종료 코드는 지금과 같다(기존 CLI 테스트가 그대로 통과). |
| REQ4 | orch 는 board.ts 를 프로세스로 띄우지 않고 보드 저장소를 import 해 쓴다 | 마지막 PR 뒤 orch 의 `skills/orch/scripts` 에 board.ts 를 띄우는 코드와 `staleBoardWrite` 가 없다. |
| REQ5 | 테스트가 board.ts 를 띄우는 비용이 사라진다 | `orch-loop-step-ready.spec.ts` 가 board.ts 를 띄우지 않는다. |

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 목적 | 정확성(전부 또는 전무)을 기준으로 interface 를 짜고, 속도는 import 로 따라오게 한다 | 사용자 2026-12-13 | 기각: 속도만. 부분 반영이 남는다 |
| DECISION2 | 모듈 자리 | `modules/work-board/` 에 새 파일. board.ts 는 얇은 CLI adapter | 사용자 2026-12-13 | 기각: board.ts 에서 바로 내보내기. CLI 파일이 라이브러리를 겸하고 훅 모듈까지 함께 읽힌다 |
| DECISION3 | 트랜잭션 범위 | 잠금 한 번에 보드 전체. 여러 항목에 전부 반영하거나 하나도 반영하지 않는다 | 사용자 2026-12-13 | 기각: 항목 하나씩. 항목 사이가 따로 반영된다 |
| DECISION4 | 오래된 쓰기 | 호출부가 "보드를 받아 동작을 돌려주는 동기 함수" 를 넘기고 저장소가 잠금 안에서 부른다. 지문 방식은 CLI 에만 남긴다 | 사용자 2026-12-13 | 기각: 지문 유지에 결과만 타입으로. 거절되면 호출부가 다시 읽어야 한다 |
| DECISION5 | 함수 제약 | 동기 함수만 받는다. 외부 사실은 호출부가 잠금 밖에서 미리 읽어 넘긴다 | 사용자 2026-12-13 | 기각: 비동기 허용. 느린 조회가 잠금을 쥐어 다른 쓰기가 5초 제한에 걸린다 |
| DECISION6 | 출력 | 핵심 함수는 결과 값(바뀐 항목, 경고, 거절 이유)을 돌려준다. 출력 문구는 CLI adapter 만 만든다 | 사용자 2026-12-13 | 기각: 그대로 감싸기. 문구가 다시 interface 가 된다 |
| DECISION7 | 읽기 | orch 쪽 읽기도 저장소의 정규화 하나로 맞춘다 | 사용자 2026-12-13 | 기각: 쓰기만. 읽기 모델 두 벌이 남는다 |
| DECISION8 | 순서 | 1) 저장소 모듈과 CLI adapter(동작 그대로) 2) board-sync, board-follow 3) 나머지 호출부와 읽기 통일 | 사용자 2026-12-13 | 기각: 한 번에. diff 가 크고 실패 원인을 찾기 어렵다 |
| DECISION9 | 테스트 | 저장소 interface 에서 테스트하는 방식으로 바꾼다. CLI 는 명령 계약 테스트 몇 개만 남긴다. 확인하던 동작은 줄이지 않는다 | 사용자 2026-12-13 | 기각: 덧쌓기. 같은 동작을 두 곳에서 보고 시간도 줄지 않는다 |
| DECISION10 | 기록 | [ADR-029](../../../adr/029-board-write-lock.md) 의 기각 항목("통째 저장을 없애고 줄 단위 동작으로만 고친다: 호출자의 명령 조립을 다시 써야 한다")을 대신하는 새 ADR. 용어는 루트 `GLOSSARY.md` | 사용자 2026-12-13 | 기각: 설계 문서에만. [ADR-029](../../../adr/029-board-write-lock.md) 와 어긋나 보인다 |

## 도메인 규칙 변경

도메인 규칙 변경 없음: 보드의 저장 꼴과 명령의 의미를 바꾸지 않는다.

## 용어

용어는 루트 [`GLOSSARY.md`](../../../../GLOSSARY.md) 가 정한다.
