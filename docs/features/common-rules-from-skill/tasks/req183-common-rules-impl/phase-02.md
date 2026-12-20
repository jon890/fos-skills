# Phase 02. 정리 명령과 검사 명령

**Execution profile**: deep

## 목표

`orch spec common-migrate` 가 사본을 잃는 것 없이 정리하고, `orch spec common-check` 가 빠뜨린 저장소를 한 번에 찾는다.

**범위 외**: init, lint, 띄우기 연결.

## 컨텍스트

**요구사항**: REQ5, REQ6, REQ7

**근거 문서**: `docs/features/common-rules-from-skill/spec.md`, `docs/features/common-rules-from-skill/design.md`

- 명령 표는 `skills/orch/scripts/lib/commands.ts`, 참고 파일 갱신은 `skills/orch/bin/orch.ts` 의 `refreshReference` 다.
- 잠금은 설정, 저장소 파일 순서다. `init-apply.ts` 의 `applyPlan` 과 같다.
- 등록 저장소는 `orcaJson(['repo', 'list'])` 로 읽는다(`lib/records/feedback-loop.ts` 참조).

## 의도 메모

- 모르는 줄은 남길 줄에 넣는다. 지울 근거가 없는 줄을 지우지 않는다.
- 칸만 있는 틀의 줄은 문장 비교에 쓰지 않는다. 모든 문장과 맞기 때문이다.
- 지난 틀의 문장은 Git 이력에서 한 번 뽑은 JSON 을 쓰고 갱신하지 않는다.

## 작업 항목

### 1. `common-history.json`

틀의 Git 이력에 있던 줄의 고유 목록이다.

### 2. `common-migrate.ts`

분류, 값 읽기, 지문, 미리보기, 적용, 원본 보관, 되돌리기 명령 출력을 둔다. 설계의 분류 표를 따른다.
`sync-common.ts` 의 `verifyCommandOf` 와 `verifyCandidates` 를 이 파일로 옮기고 `sync-common.ts` 는 phase 03 까지 여기서 가져다 쓴다.

### 3. `common-check.ts`

저장소마다 `COMMON-OK`, `COMMON-COPY`, `COMMON-VALUES`, `COMMON-FAIL` 한 줄을 내고 0, 1, 2 로 끝난다.

### 4. 명령 표와 진입점

두 명령에 참고 파일을 갱신하지 않는다는 표시를 둔다. 정리 명령은 `--apply` 일 때만 갱신한다.

### 5. 테스트 `skills/orch/scripts/spec/common-migrate.spec.ts`, `skills/orch/scripts/spec/common-check.spec.ts`

분류 표의 행마다 입력 하나, 미리보기 전후 파일 동일, 틀린 지문 거절, 보관본과 원본 동일, 다른 `finish.specs_dir` 에서 되돌리기, 중간 실패 뒤 재적용, 검사 명령의 줄과 종료 코드와 목록 조회 실패를 본다.
서버 접속 값을 정하지 못하면 적용을 거절하는지, 이름 없는 한 줄 규칙이 칸만 있는 틀의 줄과 같다고 나오지 않는지, 두 명령이 `config.reference.jsonc` 도 바꾸지 않는지 본다.

## 검증

```bash
node --test skills/orch/scripts/spec/common-migrate.spec.ts skills/orch/scripts/spec/common-check.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/spec/common-history.json` | 신규 |
| `skills/orch/scripts/spec/common-migrate.ts` | 신규 |
| `skills/orch/scripts/spec/common-migrate.spec.ts` | 신규 |
| `skills/orch/scripts/spec/common-check.ts` | 신규 |
| `skills/orch/scripts/spec/common-check.spec.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/bin/orch.ts` | 수정 |
