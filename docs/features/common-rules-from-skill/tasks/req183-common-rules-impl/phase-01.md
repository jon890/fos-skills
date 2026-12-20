# Phase 01. 합치기 함수와 저장소 값

**Execution profile**: standard

## 목표

틀, 저장소 값, 저장소 파일을 합친 본문을 돌려주는 순수한 경계를 만든다. 띄우기, 검사, 정리, lint 가 모두 이 함수를 부른다.

**범위 외**: 띄우기 연결, 정리 명령, 검사 명령, 사본 맞추기 제거.

## 컨텍스트

**요구사항**: REQ3, REQ8, REQ9

**근거 문서**: `docs/features/common-rules-from-skill/spec.md`, `docs/features/common-rules-from-skill/design.md`

- 항목과 이름 표시는 `skills/orch/scripts/lib/spec/common-rules.ts` 의 `ruleBodies`, `ruleMarks`, `outsideFences` 가 읽는다.
- 설정 키는 `skills/orch/scripts/core/config-keys.ts` 의 `WORKER` 와 `skills/orch/scripts/core/config-schema.ts` 의 `fromKeys('worker', ...)` 두 곳에 더한다.
- 기본값과 `READ_FIRST_FILES` 는 `skills/orch/scripts/lib/setup/init-apply.ts` 의 `specValues` 에 있다. 새 모듈로 옮기고 init 이 가져다 쓴다.
- 저장소 파일 위치는 `finish.specs_dir`, 없으면 `pathOf('specs', repo)` 다.

## 의도 메모

- 합치기는 파일을 쓰지 않는다. 쓰기는 띄우기와 정리 명령이 맡는다.
- 이름 표에는 틀의 Git 이력에 있던 이름을 모두 둔다. 없앤 이름은 `adr`, `review-subagents`, `wait-subagent`, `study-add`, `verify-provider-limit` 이다.
- 무거운 검사 목록은 값으로 만들지 않고 `heavy` 설정을 가리킨다.

## 작업 항목

### 1. 틀의 모든 최상위 항목에 이름을 붙이고 DECISION5 규칙을 더한다

칸이 다른 규칙과 한 줄에 있으면 하위 줄로 나눈다(`COMMIT_FORMAT`, `BASE`, `REPO`). 사본을 만들라는 주석을 지운다.

### 2. `common-rules.ts` 에 이름 표와 이름 문제 판정을 둔다

지금 이름, 없앤 이름과 안내, 모르는 이름, 겹친 이름, 한 항목의 이름 둘, 하위 줄에만 있는 이름을 구분한다.

### 3. `worker.common` 설정 키

문자열 한 줄이나 `false` 를 받고 문자열 `"false"` 와 모르는 이름을 거절한다.

### 4. `common-document.ts`

저장소 파일 위치, 정리 표시, 상태 판정(정리함, 파일 없음, 정리 안 함), 값 채우기, 합치기를 둔다. 본문, 빠진 값, 경고, 오류를 돌려준다.

### 5. `common-document.spec.ts`

합친 문서에 세 가지가 모두 있고 칸이 남지 않는지, 바꿔 쓴 항목이 한 번만 나오는지, 값을 하나씩 비우면 그 줄만 빠지는지, 모르는 이름은 막고 없앤 이름은 경고하는지, 문자열 `"false"` 를 거절하고 `false` 와 기본값은 빈 값이 아닌지 본다.

## 검증

```bash
node --test skills/orch/scripts/lib/spec/common-document.spec.ts skills/orch/scripts/lib/spec/template-script-path.spec.ts skills/orch/tests/structure/docs-contract.spec.ts skills/orch/tests/structure/config-docs.spec.ts skills/orch/scripts/core/config-schema.spec.ts skills/orch/scripts/core/config-zone-small-readers.spec.ts skills/orch/scripts/lib/config-schema-readers.spec.ts skills/orch/scripts/spec/sync-common.spec.ts skills/orch/scripts/spec/sync-common-verify.spec.ts skills/orch/scripts/spec/spec-lint.spec.ts skills/orch/scripts/lib/setup/init-apply.spec.ts skills/orch/scripts/doctor/orch-doctor.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/templates/spec-common.md` | 수정 |
| `skills/orch/scripts/lib/spec/common-rules.ts` | 수정 |
| `skills/orch/scripts/lib/spec/common-document.ts` | 신규 |
| `skills/orch/scripts/lib/spec/common-document.spec.ts` | 신규 |
| `skills/orch/scripts/core/config-keys.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/lib/setup/init-apply.ts` | 수정 |
| `skills/orch/scripts/lib/setup/init-apply.spec.ts` | 수정 |
| `skills/orch/scripts/spec/sync-common.spec.ts` | 수정 |
| `skills/orch/tests/fixtures/config-samples.ts` | 수정 |
| `skills/orch/tests/fixtures/config-zone-small-docs.json` | 수정 |
| `skills/orch/scripts/core/config-zone-small-readers.spec.ts` | 수정 |
