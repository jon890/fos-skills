# Phase 05. 문서와 양식의 경로

**Execution profile**: standard

## 목표

안내하는 경로를 새 배치에 맞추고, 설계 문서에 구현에서 정한 것을 적는다.

**범위 외**: 코드 동작.

## 컨텍스트

**요구사항**: REQ1

**근거 문서**: `docs/features/orch/state-layout/state-paths.md` 의 "orch 코드 밖에서 읽는 곳"

## 의도 메모

- 명령으로 읽는 곳은 `orch paths state/<이름>` 을 쓴다. 두 배치에서 모두 맞다.

## 작업 항목

### 1. `docs/data-schema.md`

상태 파일의 저장 위치를 `store/<폴더>/<이름>` 으로 고치고 `store-gate/` 와 `session-versions/` 를 더한다.

### 2. `skills/orch/templates/model-compare-record.md`, `skills/orch/templates/hook.ts`, `skills/orch/scripts/lib/help/knowledge.ts`

`orch paths state/<이름>` 을 쓰게 고친다.

### 3. `docs/features/orch/state-layout/design.md`, `skills/orch/changes/state-layout-move.minor.md`

명령 이름과 모듈을 설계에 적고 변경 조각을 더한다.

**테스트 예외**: 안내 글만 바꾼다. 문서 검사가 형식을 본다.

## 검증

```bash
node --test skills/orch/tests/structure/docs-contract.spec.ts skills/orch/tests/structure/docs-size.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `docs/data-schema.md` | 수정 |
| `docs/features/orch/state-layout/design.md` | 수정 |
| `skills/orch/templates/model-compare-record.md` | 수정 |
| `skills/orch/templates/hook.ts` | 수정 |
| `skills/orch/scripts/lib/help/knowledge.ts` | 수정 |
| `skills/orch/changes/state-layout-move.minor.md` | 신규 |
