# Phase 03. 체크 쓰기와 덮어쓰기 확인

**Execution profile**: deep

## 목표

첫 답을 받은 저장소에서 끝난 조건에 체크를 넣고, 그 사이 사람이 저장한 글을 지킨다.

**범위 외**: 첫 답을 적는 명령과 닫기는 다음 PR 이 만든다. 운영에서는 답이 없어 쓰기가 실행되지 않는다.

## 컨텍스트

회차는 `skills/orch/scripts/board/board-refresh.ts` 의 목록 단계에서, 답은 `skills/orch/scripts/board/board-conditions.ts` 에서 체크로 이어진다. 잠금과 호출 장부는 `skills/orch/scripts/lib/board/issue-evidence.ts` 의 닫기를 따른다.

**요구사항**: REQ2, REQ8

**근거 문서**: `docs/features/board/board-refresh/design.md` 의 "체크와 닫기의 차례"

## 의도 메모

- 개정은 시각으로 고르지 않는다. 바탕 개정의 id 와 목록의 순서로 고른다.
- 보낸 글과 같은 개정이 둘 이상이고 앞 개정이 바탕과 다르면 누구의 것인지 모른다. 보내지 않고 알린다.
- 설정을 끄거나 답이 없으면 하던 쓰기의 마무리도 하지 않는다. 쓰기 호출 0건이 먼저다. 끝내지 못한 기록은 보이기만 한다.

## 작업 항목

### 1. `skills/orch/scripts/lib/board/issue-check.schema.ts`

첫 답, 바꾼 기록, 짧은 맡음 표시의 형식을 정한다. 형식이 틀리면 던진다.

### 2. `skills/orch/scripts/lib/board/issue-check.ts`

한 이슈를 새로 읽고, 맡고, 기록하고, 보내고, 편집 기록으로 확인한다. 끊긴 기록과 남은 맡음 댓글을 이어 처리한다.

### 3. 회차와 답

회차마다 이슈 세 개까지, 남은 시간이 10초 이상일 때만 시작한다. 체크한 수를 요약에 적는다. 다른 인스턴스가 맡은 이슈는 등록한 상대에게 한 번 알린다.

### 4. 테스트

`skills/orch/scripts/lib/board/issue-check.spec.ts` 에서 사람이 끼어드는 경우부터 본다. 기록을 남기는 지점마다 끊고 다음 회차를 돌린다. 설정과 답의 모든 경우에 쓰기 호출이 0건인지 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/board/issue-check.spec.ts skills/orch/scripts/lib/board/issue-conditions.spec.ts skills/orch/scripts/lib/board/refresh-summary.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board/issue-check.schema.ts` | 신규 |
| `skills/orch/scripts/lib/board/issue-check.ts` | 신규 |
| `skills/orch/scripts/lib/board/issue-check.spec.ts` | 신규 |
| `skills/orch/scripts/lib/board/issue-conditions.ts` | 수정 |
| `skills/orch/scripts/lib/board/refresh-state.ts` | 수정 (등록한 상대에게 보내는 함수) |
| `skills/orch/scripts/board/board-refresh.ts` | 수정 |
| `skills/orch/scripts/board/board-conditions.ts` | 수정 |
| `skills/orch/tests/helpers/conditions-world.ts` | 수정 (쓰기를 받는 가짜 GitHub) |
| `docs/data-schema.md` | 수정 (목차) |
