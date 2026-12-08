# Phase 01. 보드에 워커의 현재 활동 표시

**Execution profile**: standard

## 목표

보드를 펼치지 않아도 워커가 실제 일하는 위치와 마지막 활동을 보고 해당 터미널을 연다.

**범위 외**: 머지 큐의 직접 차례 표시와 구조화된 PR 줄 연결. 기존 진행률과 배정 상태는 그대로 읽는다.

## 컨텍스트

보드 훅의 `loadLive`가 다음 스냅숏을 교체하고 `itemView`가 단계와 워커 줄을 그린다. `board-worker-list.ts`가 Orca 목록을 읽는다. `feature-steps`와 `todo-steps`에 실제 단계 번호가 있다. `nap`이 Gate의 검사 사이 대기 구간을 맡는다.

**요구사항**: REQ1, REQ2, REQ3, REQ4, REQ5, REQ6 (기존 보드의 워커와 단계 사례)

**근거 문서**: `docs/features/board-working-indicator/spec.md`, `docs/features/board-working-indicator/design.md`

## 의도 메모

- 배정과 활동을 구별한다. 지난 터미널 출력과 PR의 체크 상태는 작업 중의 근거로 쓰지 않는다.
- 워커 조회 실패는 활동을 지우고 터미널 조회 실패는 단추와 시각만 지운다.

## 작업 항목

### 1. 최신 Orca 워커, 질문, 터미널과 Gate 대기를 읽는다

신선하고 살아 있는 Orca 관측에서 활동을 판독한다. 질문과 같은 Run의 열린 승인 대기를 dispatch로 맞춘다. 터미널 목록은 호스트마다 한 번 읽는다. Gate의 실제 대기 동안만 PID 실행 정보와 터미널을 상태 폴더에 남긴다.

### 2. 제목, 단계, 워커 줄을 그린다

정확히 연결된 워커의 활동만 항목에 붙인다. 미완료 단계가 하나로 좁혀지면 접힌 보기에서도 그린다. 한 워커의 터미널만 단추가 가리키며 마지막 출력 시각을 워커 줄에 표시한다. 정적 환경에서도 글자가 남고, 전환 실패는 알림으로 안내한다.

### 3. 입력과 화면의 갱신을 검증한다

`working-indicator.spec.ts`와 `working-indicator.test.ts`에서 실제 Orca 응답을 본뜬 입력으로 화면, 터미널 요청과 조회 실패 뒤 정리를 확인한다. `gate-activity.spec.ts`에서 Gate의 대기 중 기록과 정리를 확인한다.

## 검증

```bash
node scripts/run-tests.ts extensions/work-board/tests/working-indicator.spec.ts skills/orch/tests/gate-activity.spec.ts extensions/work-board/tests/board-workers.spec.ts
node scripts/run-tests.ts --tsc-only
claude plugin test .
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/board-queries/board-worker-list.ts` | 수정 |
| `skills/orch/scripts/lib/board-queries/board-terminal-list.ts` | 신규 |
| `skills/orch/scripts/lib/board-queries/board-approval-view.ts` | 수정 |
| `skills/orch/scripts/lib/gate-activity.ts` | 신규 |
| `skills/orch/scripts/queue/gate.ts` | 수정 |
| `skills/orch/scripts/queue/steps/model.ts` | 수정 |
| `skills/orch/scripts/queue/steps/runtime.ts` | 수정 |
| `skills/orch/changes/board-worker-activity.minor.md` | 신규 |
| `modules/work-board/activity.ts` | 신규 |
| `extensions/work-board/bin/gate-activity.ts` | 신규 |
| `extensions/work-board/hooks/register.js` | 수정 |
| `extensions/work-board/tests/working-indicator.spec.ts` | 신규 |
| `extensions/work-board/tests/working-indicator.test.ts` | 신규 |
| `skills/orch/tests/gate-activity.spec.ts` | 신규 |
| `extensions/work-board/README.md` | 수정 |

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 같은 보드의 두 작업 항목 | 플러그인 테스트로 한 워커만 일하게 조회한다 | 해당 항목 제목만 작업 중이다 | Orca 스텁 | worker | 없음 | PR 전 |
| REQ2 | 서로 다른 단계에서 일하는 워커와 연결이 모호한 워커 | 접힌 화면을 그린다 | 연결된 단계만 원래 순서로 보이고 모호한 활동은 제목에 남는다 | Orca 스텁 | worker | 없음 | PR 전 |
| REQ3 | 열린 질문과 승인 대기, 살아 있는 Gate 대기 | 대기에서 작업 재개, 종료 또는 조회 실패 순으로 갱신한다 | 답 기다림이 보이며 이전 움직임은 다음 갱신에서 없어진다 | Orca 스텁 | worker | 없음 | PR 전 |
| REQ4 | 터미널이 있는 워커와 단계 | 각 단추를 누른 뒤 터미널 닫힘 응답을 받는다 | 같은 핸들로 전환하고 실패를 알린다 | Orca 스텁 | worker | 없음 | PR 전 |
| REQ5 | 정적 모션 설정 | 작업 중 항목을 그린다 | 글자와 고정 장식을 읽을 수 있다 | 플러그인 테스트 | worker | 없음 | PR 전 |
| REQ6 | 최근 출력이 있는 워커와 시각을 모르는 워커 | 접힌 화면을 그린다 | 유효한 출력의 상대 시각만 워커 줄에 나온다 | 플러그인 테스트 | worker | 없음 | PR 전 |
