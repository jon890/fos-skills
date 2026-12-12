# Phase 03. 리뷰 회차를 기록한다

**Execution profile**: standard

## 목표

PR 마다 설정한 리뷰 출처의 리뷰를 모두 세어 `review_rounds` 와 `reviews` 를 남긴다.

**범위 외**: 첫 리뷰 판정은 바꾸지 않는다.

## 컨텍스트

**요구사항**: REQ3

**근거 문서**: `docs/features/smart-routing/spec.md`, `docs/features/smart-routing/design.md` 의 "실측 기록 칸"

- `skills/orch/scripts/lib/routing-log.ts` 의 `reviews()` 가 출처마다 첫 리뷰만 고른다.

## 의도 메모

- 표 출처는 표나 크기 꼴이 든 리뷰와 댓글, 배지 출처는 PR 리뷰와 "문제 없음" 댓글을 센다. 같은 커밋의 두 리뷰는 둘이다.

## 작업 항목

### 1. `lib/routing-log.ts` 의 `reviews()`

출처마다 맞는 리뷰를 모두 모아 `reviews: [{source, at, commit}]` 와 `review_rounds` 를 낸다. 리뷰 조회가 실패하면 둘 다 `null`.

### 2. 테스트 `skills/orch/tests/lib-routing-log.spec.ts`

같은 커밋에 두 번 받은 리뷰가 둘로 세지는 시나리오, 조회 실패 시 null.

## 검증

```bash
node --test skills/orch/tests/lib-routing-log.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/routing-log.ts` | 수정 |
| `skills/orch/tests/lib-routing-log.spec.ts` | 수정 |
