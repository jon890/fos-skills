# Phase 01. 공통 지시서 검증 줄에 표지를 붙이고 기존 사본을 옮긴다

**Execution profile**: standard

## 목표

틀(`skills/orch/templates/spec-common.md`)의 검증 줄에 `<!-- orch-rule: verify -->` 를 붙이고, `orch spec sync-common` 이 표지 없는 기존 사본의 검증 줄을 저장소 명령은 그대로 둔 채 관리 항목으로 옮긴다.

**범위 외**: `orch init` 의 검증 명령 갱신(phase 3).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/orch-onboarding/design.md` "책임과 경계", "저장소 조사와 적용"

- 지금 sync-common 은 표지 없는 옛 항목을 첫 줄이 틀과 같을 때만 찾는다(`ruleHead` 비교). 검증 줄은 `{{VERIFY_CMD}}` 를 채웠고 저장소가 뒤에 문장을 덧붙이기도 해 이 비교로는 찾지 못한다. 찾더라도 자리표시자가 있는 틀 항목은 `SYNC-MANUAL` 이 된다.
- 이행 규칙: 표지 없는 최상위 목록 줄 가운데 `검증 명령(` 바로 뒤에 백틱 명령이 든 줄(다른 문장 뒤에 이어 쓴 줄, 두 겹 백틱 포함)이 정확히 하나면 그 줄 끝에 표지를 붙인다. 틀과 본문이 같으면(`sameBody`) `verify`, 다르면 저장소 문장을 지키도록 `verify keep` 을 붙인다. 없거나 여럿이면 `SYNC-MANUAL` 로 남긴다.
- sync-common 의 `--apply` 는 지시서 파일 잠금(`withFileLock`) 안에서 다시 읽고 쓴다. phase 3 의 적용이 같은 잠금을 쓴다.

## 작업 항목

### 1. `templates/spec-common.md` 검증 줄에 표지를 붙인다.
### 2. `scripts/spec/sync-common.ts` 에 검증 줄 이행과 지시서 잠금을 더한다. 검증 줄을 찾는 함수(`findVerifyLine`)를 내보내 phase 3 이 같은 규칙을 쓴다.
### 3. `tests/sync-common-verify.spec.ts`

틀과 같은 줄, 문장을 덧붙인 줄, 후보 없음, 후보 둘, 재실행 무변경, 저장소 명령 보존.
### 4. `skills/orch/references/spec-writing.md` 에 검증 줄 표지와 keep 이행을 적는다.

## 검증

```bash
node --test skills/orch/tests/sync-common.spec.ts skills/orch/tests/sync-common-verify.spec.ts skills/orch/tests/spec-lint.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/templates/spec-common.md` | 수정 |
| `skills/orch/scripts/spec/sync-common.ts` | 수정 |
| `skills/orch/tests/sync-common-verify.spec.ts` | 신규 |
| `skills/orch/references/spec-writing.md` | 수정 |
