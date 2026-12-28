# 보드 업무 링크 구현 검증 기록

보드 항목에서 업무(두레이 등)를 바로 여는 기능을 만들 때 무엇을 확인했는지 남긴 기록이다. 무엇을 만들었는지는 [스펙](spec.md)과 [설계](design.md)에 있다.

구현은 PR #486 과 후속 #489(칩을 제목 윗줄에 둠)로 머지됐다.

- 환경: macOS, Node 24.22.1, Claude Code 2.1.323
- 방법: 임시 저장소와 가짜 Orca, GitHub, 업무 도구로 실행했다. worker 한 명이 순서대로 구현했다.
- 성격: 구현자의 로컬 실행 결과다. 독립 리뷰는 PR 에서 받았다.

## 요구사항별 실행 근거

2026-11-13 에 구현하며 실행한 결과다. 중간에 고친 것까지 더해 마지막에는 모두 통과했다.

| 요구사항 | 관측한 결과 |
| --- | --- |
| REQ1 | 상태 없이 번호와 주소를 넣고 고치고 지운다. 기본 프로젝트를 붙이고, 틀린 주소는 저장하지 않는다 |
| REQ2 | 표시, 칩, 제목의 순서와 칩의 모양, 결정과 완료 줄, 제목 단추의 동작이 맞다. 창 테스트 95개가 통과했다 |
| REQ3 | 두 어댑터의 설정을 받고 빠진 값과 모르는 키를 거절한다. CLI 오류, 없는 id, 시간 제한을 다룬다 |
| REQ4 | 새 항목, 기존 항목, 다시 열기, 중간 과정에서 같은 줄의 번호와 주소만 저장한다. 업무 도구를 부르지 않는다 |
| REQ5 | PR 제목이 보드 맞추기까지 전달된다. 두 길 모두 한글 프로젝트 번호를 저장하고, PR 이 이미 있는 항목은 그대로 둔다 |
| REQ6 | 주소를 채운다. 실패는 처음 한 번만 알리고 30분마다 다시 한다. 재시작, 설정 없음, 완료 제외, 시간 예산을 확인했다 |
| REQ7 | 사람이 넣은 번호와 주소를 지킨다. 주소를 만드는 사이 번호가 바뀌거나 항목이 사라지면 쓰지 않고, 실패로 세지 않는다 |
| REQ8 | 설정, 칸, 명령, 상태 파일, 설치 뒤 루프를 다시 띄우라는 안내를 문서와 대조했다. 옛 명령 표기를 찾아 고쳤다 |
| REQ9 | 새 제목에 번호를 붙이지 않고 번호 칸으로 먼저 찾는다. 번호 칸이 빈 옛 항목만 제목으로 찾고, 기존 제목은 그대로 둔다 |

REQ4 의 업무 연결 줄은 앞에 빈 줄이나 목록 기호가 있어도 읽는다.

### 테스트가 있는 곳

그 뒤 테스트 파일을 코드 옆으로 옮겼다. 지금 자리는 다음과 같다. `node scripts/run-tests.ts <경로>` 로 실행한다.

| 요구사항 | 테스트 |
| --- | --- |
| REQ1 | [업무 칸 쓰기](../../../../extensions/work-board/tests/board-task-ref.spec.ts), [`orch board set`](../../../../skills/orch/scripts/board/board-edit-repo.spec.ts) |
| REQ2 | [창](../../../../extensions/work-board/tests/pane.test.ts), [도구 이름](../../../../extensions/work-board/tests/task-tool.spec.ts) |
| REQ3 | [어댑터 판정](../../../../skills/orch/scripts/core/task-adapters.spec.ts), [CLI 호출](../../../../skills/orch/scripts/lib/board/task-adapters.spec.ts), [설정 명령](../../../../skills/orch/scripts/config/orch-config.spec.ts) |
| REQ4, REQ9 | [띄우기](../../../../skills/orch/scripts/worker/launch-worker-review.spec.ts), [보드 항목에 붙이기](../../../../skills/orch/scripts/lib/board/board-attach.spec.ts) |
| REQ5 | [보드 맞추기](../../../../skills/orch/scripts/board/board-sync-events.spec.ts), [완료 확인](../../../../skills/orch/scripts/loop/completion-watch.spec.ts), [번호 읽기](../../../../skills/orch/scripts/lib/board/board.spec.ts), [루프](../../../../skills/orch/scripts/loop/orch-loop.spec.ts) |
| REQ6 | [주소 만들기](../../../../skills/orch/scripts/lib/board/loop-task-links.spec.ts), [루프](../../../../skills/orch/scripts/loop/orch-loop.spec.ts) |
| REQ7 | REQ1, REQ4, REQ5, REQ6 의 테스트에 값이 든 항목을 함께 둔다 |
| REQ8 | [설정 설명](../../../../skills/orch/tests/structure/config-docs.spec.ts), [문서의 스크립트 이름](../../../../scripts/docs/doc-script-refs.spec.ts) |

창 테스트만 `claude plugin test .` 으로 실행한다.

## 문서 대조

- 데이터 스키마, orch 의 설정과 보드 참조, 보드 동작 문서를 스펙과 대조했다.
- 당시 결정 기록(`git show 330dbf4:docs/adr/031-board-task-adapter.md`)의 경계를 지켰다. 판정은 core, 외부 호출은 lib, 저장은 보드, 표시는 창이다. core 경계 검사도 통과했다.
- 공통 코드로 뺄 만한 중복은 없었다. 업무 도구의 값 변환은 새 어댑터에만 있고, 보드와 창과 루프는 그 결과만 쓴다. 그때 있던 알림함(inbox) 스킬의 도구 호출은 설정과 수명이 달라 합치지 않았다.

## 결정

- **설정이 없는 저장소의 루프 결과는 전과 같다.** 업무 주소 단계는 오류가 났을 때만 그 오류를 결과에 적고, 다음에 성공하면 지운다. 늘 빈 칸을 더하지 않으므로 루프 출력을 보는 기존 테스트가 그대로 통과한다.
- **실패 기록은 파일에 남긴다.** 보드에 쓰는 시점에 번호를 다시 확인한다.
- **업무 도구 호출은 보드 잠금 밖에서 끝낸다.**

## 머지 뒤 실제 환경 확인

2026-11-14 에 사내 환경에서 확인했다. 응답 본문과 사내 주소는 공개 저장소라 옮기지 않는다.

- **`dooray` CLI 의 실제 응답**: CLI 0.33.0 에서 `dooray --json post get 한글-프로젝트 458` 을 읽기 전용으로 실행했다. 맨 위 `id`(19자리 postId)와 `project.code`(한글 프로젝트 코드)가 나왔다. 응답의 `id` 로 주소를 만든다는 설계와 맞다.
- **주소 자동 채우기**: 사내 저장소 A 의 상주 루프가 번호만 있던 항목 셋의 주소를 만들었다. 로그에 `TASK-LINK <항목 id> 한글-프로젝트/<번호>` 줄이 셋 있고, `task` 칸에 `/project/tasks/<postId>` 형식 주소가 생겼다. 실패 기록은 비어 있었다.
- **창의 칩**: 사용자가 실제 창에서 칩이 좁은 폭에 눌리는 것을 보고 #489 로 제목 윗줄에 옮겼다.

## 확인하지 못한 것

- 칩을 눌렀을 때 같은 두레이 업무가 열리는지, 제목을 눌렀을 때 요청문이 채워지는지는 실제 코디네이터 세션에서 확인한 기록이 없다. 창 테스트로만 확인했다.
- 채워진 주소가 같은 업무를 여는지 브라우저로 본 기록도 없다. postId 는 응답의 `id` 라 같은 업무일 가능성이 높지만 확인한 것은 아니다.
