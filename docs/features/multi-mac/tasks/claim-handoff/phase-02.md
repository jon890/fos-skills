# Phase 02. worker 시작 전 맡음 확인

**Execution profile**: standard

## 목표

이슈를 연결한 항목의 worker 를 띄우기 전에 맡음을 판정해, 이 맥이 맡지 않았으면 worker 를 만들지 않는다.

**범위 외**: 이슈 없는 항목(지금처럼 시작한다).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/multi-mac/spec.md`, `docs/features/multi-mac/design.md` 의 "실패와 일관성"

- `skills/orch/scripts/worker/launch-worker.ts` 는 지시서의 `보드 항목 id:` 를 `boardIdOf` 로 읽은 뒤 `registerBoard` 를 부른다. 그 앞에서 확인한다.

## 작업 항목

### 1. `claims.ts` 의 `startCheck`

이슈가 없으면 통과. 이 맥이 맡았고 넘기는 중이 아니며 끝나지 않은 인계 기록이 없을 때만 통과. 그 밖에는 이유와 다음 할 일을 낸다.

### 2. `launch-worker.ts` 에서 호출

거절이면 worker 를 만들지 않고 이유를 낸다.

### 3. 테스트 `skills/orch/tests/claims-start.spec.ts`

상대 맥이 맡음, 맡은 쪽 없음, 넘기는 중, 조회 실패에 거절하고 이 맥이 맡았을 때 통과하는지 본다.

## 검증

```bash
node --test skills/orch/tests/claims-start.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/claims.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/tests/claims-start.spec.ts` | 신규 |
