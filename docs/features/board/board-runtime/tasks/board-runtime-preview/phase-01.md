# Phase 01. 시안 보관과 비교

**Execution profile**: standard

## 목표

승인 카드마다 원문을 복사해 같은 경로를 덮어써도 비교할 수 있게 한다.

**범위 외**: 호스트 연결과 승인 실행

## 컨텍스트

**요구사항**: REQ5, REQ8

**근거 문서**: `docs/features/board/board-runtime/spec.md`, `docs/features/board/board-runtime/design.md`

## 의도 메모

기존 check가 원래 경로의 변경을 감지하므로 별도 보관본을 카드에 연결한다.

## 작업 항목

### 1. applyAdd와 board-approval에서 승인 잠금 안에 직전 버전과 원문 해시를 묶고 기존 카드와 같은 기한 동안 지킨다.
### 2. 승인 저장소와 보관 경로, 링크, 해시를 검사한 뒤 Markdown과 생성기의 본문만 문자열로 읽는다.
### 3. `board-approval.spec.ts`, `approvals.spec.ts`, `compare.spec.ts` 테스트에서 명시한 전후와 직전 수정본, 새 글을 구별하고 누락과 변조, 긴 글과 기존 카드를 대역으로 검증한다.

이전 카드 정리 뒤에도 직전 사본을 지키고 저장소와 최신 버전이 맞는지 확인한다. 조회 세대는 기존 runtime-repos가 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/board/board-approval.spec.ts skills/orch/scripts/core/approvals.spec.ts modules/work-board/preview/compare.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/board/board-approval.ts` | 수정 |
| `skills/orch/scripts/board/board-approval.spec.ts` | 수정 |
| `skills/orch/scripts/core/approvals.ts` | 수정 |
| `skills/orch/scripts/core/approvals.spec.ts` | 수정 |
| `skills/orch/scripts/core/approvals.schema.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/folder-retention.ts` | 수정 |
| `skills/orch/scripts/lib/board-queries/preview/archive.ts` | 신규 |
| `skills/orch/scripts/lib/board-queries/preview/read.ts` | 신규 |
| `modules/work-board/preview/compare.ts` | 신규 |
| `modules/work-board/preview/compare.spec.ts` | 신규 |
| `docs/features/board/board-approval/design.md` | 수정 |
