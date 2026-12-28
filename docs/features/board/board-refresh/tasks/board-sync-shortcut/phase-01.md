# Phase 01. 이어 맡아 멈춘 worker 를 빠뜨리지 않는다

**Execution profile**: standard

## 목표

멈춘 worker 가 "확인할 worker" 에서 빠지는 문제를 고친다.

**범위 외**: 단축키와 결과 줄. 같은 worker 가 "항목에 안 붙은 worker" 상자에도 보이는 동작은 그대로 둔다.

## 컨텍스트

`extensions/work-board/hooks/register.js` 의 `watchedWorkers` 는 살아 있는 worker 를 어느 항목의 "확인할 worker" 로 셀지 정한다.

**요구사항**: REQ10. 이 phase 자체는 PR #2095 의 마지막 리뷰 지적을 고치는 준비다.

**근거 문서**: `docs/features/board/board-summary-toggle/spec.md`, `extensions/work-board/references/behavior.md`

## 의도 메모

- 상자에서 빼면 멈춘 이유를 볼 자리가 없어진다. 그래서 이 PR 에서는 빼지 않는다.

## 작업 항목

### 1. `watchedWorkers` 의 옛 줄 예외

`same` 은 같은 워크트리의 끝난 줄 가운데 가장 늦게 끝난 줄에만 적용한다. 그 줄에 dispatch 가 있으면 센다. dispatch 가 없고 `workedAt` 이 그 줄의 `endedAt` 이하일 때만 세지 않는다.

### 2. `extensions/work-board/tests/look-now.spec.ts`

- dispatch 없는 줄이 400분 전, dispatch `d0` 줄이 100분 전에 끝났고 `workedAt` 이 500분 전이면 확인할 worker 로 센다.

이 테스트가 고치기 전에 실패하는지 확인한다.

## 검증

```bash
node --test --test-concurrency=2 extensions/work-board/tests/look-now.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `extensions/work-board/hooks/register.js` | 수정 |
| `extensions/work-board/tests/look-now.spec.ts` | 수정 |
