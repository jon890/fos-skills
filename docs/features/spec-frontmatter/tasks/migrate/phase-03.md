# Phase 03. 공통 지시서 사본의 새 형식 안내를 sync-common 으로 옮기고 안내 문서를 맞춘다

**Execution profile**: standard

## 목표

저장소 사본이 `orch spec sync-common` 미리보기로 새 형식 안내 차이를 보고 `--apply` 로 바꿀 수 있게 하고, 전환을 마쳤는지 한 줄로 알려 준다.

**범위 외**: 다른 저장소의 사본 수정(머지 뒤 각 저장소 메인 세션이 한다).

## 컨텍스트

**요구사항**: REQ6

**근거 문서**: `docs/features/spec-frontmatter/spec.md`, `docs/features/spec-frontmatter/design.md`

- 지금 사본에서 새 형식 안내 두 항목(PR 생성 허락, PR 본문 위치)은 표지가 없어 SYNC-UNTAGGED-MISSING 정보 줄만 나온다.
- `scripts/spec/sync-common.ts` 의 syncUniqueCommon 은 표지 없는 사본 항목을 틀과 첫 줄이 같을 때만 옛 항목으로 본다.

## 의도 메모

- 두 항목에 표지(`pr-permission`, `pr-body-path`)를 붙이고 옛 첫 줄을 별칭으로 둔다. PR 생성 항목은 자리표시자 하위 항목이 있어 첫 줄만 바꾸고 하위 항목은 사본 값을 지킨다.

## 작업 항목

### 1. `templates/spec-common.md` 에 표지를 붙인다.

### 2. `sync-common.ts` 에 옛 첫 줄 별칭, 첫 줄만 바꾸는 갱신, `SYNC-FRONTMATTER` 전환 상태 줄을 더한다.

### 3. `tests/sync-common.spec.ts` 에 옛 사본의 두 항목 갱신과 상태 줄을 더한다.

### 4. 안내 문서: `SKILL.md`, `references/spec-writing.md` 에 새 지시서는 YAML 틀로 쓰고 옛 지시서는 `orch spec migrate` 로 옮기며 `worker.require_frontmatter` 로 요구를 켠다는 안내, `docs/data-schema.md` 의 worker 설정 행, 변경 조각 `skills/orch/changes/`.

## 검증

```bash
node --test skills/orch/tests/sync-common.spec.ts skills/orch/tests/sync-common-verify.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/templates/spec-common.md` | 수정 |
| `skills/orch/scripts/spec/sync-common.ts` | 수정 |
| `skills/orch/tests/sync-common.spec.ts` | 수정 |
| `skills/orch/SKILL.md` | 수정 |
| `skills/orch/references/spec-writing.md` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/spec-frontmatter-migrate.minor.md` | 신규 |
