# Phase 02. 후보 실측 값, 처리 로그 정렬, 토큰 절약 진단 계산

**Execution profile**: standard

## 목표

화면의 모델 추천 탭, 처리 로그, 진단 탭이 쓰는 순수 계산을 core 에 둔다. 파일과 명령 호출 없이 기록 배열만 받는다.

**범위 외**: 점수와 판정, 순위(PR 3 의 `core/routing-score.ts`).

## 컨텍스트

**요구사항**: REQ11, REQ13, REQ14, REQ15

**근거 문서**: `docs/features/smart-routing/design.md` 의 "후보 값과 점수", "한도 비율 계산", `docs/features/smart-routing/spec.md` DECISION13, DECISION19, DECISION22, DECISION30, DECISION31, DECISION34, DECISION36, DECISION37

- 비용은 `core/task-cost.ts` 의 `recordCost`, `tokenCost`, 한도 비율은 `core/limit-share.ts` 의 `limitShares` 를 쓴다.
- 후보 열쇠는 `core/model-names.ts` 의 `sameWorker` 로 표 후보에 맞춘다. 모델 표 후보는 호출하는 쪽이 `lib/selection.ts` 의 `modelPolicies` 로 읽어 넘긴다.
- core 는 `lib/` 를 import 하지 않는다(`skills/orch/tests/core-boundary.spec.ts`).

## 의도 메모

- 머지까지 걸린 시간은 끝난 시각 - 첫 dispatch - `minutes_waiting_user_to_end`(없으면 `minutes_waiting_user`, 그것도 없으면 0). 새 칸이 null 이면 "기록 없음" 이다.
- 후보 열쇠를 맞출 때 effort 의 `기본` 과 `null` 은 같은 값으로 본다. `sameWorker` 에 넘기기 전에 둘 다 null 로 바꾼다. 테스트에 `기본` 표 후보와 null 기록이 맞는 사례를 넣는다.
- 후보 값은 기간과 저장소 고르기와 상관없이 최근 4주의 모든 등록 저장소 기록으로 계산한다(DECISION35).
- 일부 dispatch 만 토큰이 있는 PR 은 비용 분자와 분모에서 통째로 뺀다(DECISION22).

## 작업 항목

### 1. `skills/orch/scripts/core/routing-candidates.ts`

`candidateValues(records, policies, row, opts)` 가 후보마다 PR 수, 머지 수, PR 하나 비용, 머지까지 시간 중앙값, PR 하나 한도 비율, PR 하나 CI 실패, 첫 리뷰 심각 지적, 다시 띄운 비율, 크기 구간별 비용과 시간, 저장소별 값을 낸다. `mergeMinutes(record)` 도 내보낸다.

### 2. `skills/orch/scripts/core/task-timeline.ts`

`timeline(record)` 가 띄우기, 모델 교체, 질문과 답, 리뷰 회차, CI 실행, 준비됨, 머지(닫힘)를 시각순으로 낸다. 값이 없는 단계는 빠진다.

### 3. `skills/orch/scripts/core/token-diagnosis.ts`

`diagnose(tasks, opts)` 가 네 패턴(캐시 읽기 6천만 초과, 로컬 테스트 30분 초과, 리뷰 4회 초과, 한도 멈춤 뒤 이어 받음)마다 해당 작업, 더 든 비용 추정, 추정 방법, 줄이는 법을 낸다.

### 4. 테스트

- `skills/orch/tests/routing-candidates.spec.ts`: 표 후보와 표 밖 후보, 닫힌 PR 비용 포함, 토큰 없는 PR 제외, 머지 없는 후보, 4주 밖 기록 제외, 크기 구간별 값.
- `skills/orch/tests/task-timeline.spec.ts`: 모든 단계가 시간순, 빈 단계가 빠짐, 모델 교체.
- `skills/orch/tests/token-diagnosis.spec.ts`: 패턴마다 기준 바로 위와 아래, 더 든 비용 추정.

## 검증

```bash
node --test skills/orch/tests/routing-candidates.spec.ts skills/orch/tests/task-timeline.spec.ts skills/orch/tests/token-diagnosis.spec.ts skills/orch/tests/core-boundary.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/routing-candidates.ts` | 신규 |
| `skills/orch/scripts/core/task-timeline.ts` | 신규 |
| `skills/orch/scripts/core/token-diagnosis.ts` | 신규 |
| `skills/orch/tests/routing-candidates.spec.ts` | 신규 |
| `skills/orch/tests/task-timeline.spec.ts` | 신규 |
| `skills/orch/tests/token-diagnosis.spec.ts` | 신규 |
