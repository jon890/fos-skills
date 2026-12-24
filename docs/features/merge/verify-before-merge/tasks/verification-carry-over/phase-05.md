# Phase 05. 상태 조회와 안내 문서

**Execution profile**: standard

## 목표

사람이 앞 통과를 이어 썼는지와 그 이유를 `orch verification status` 와 문서에서 확인한다.

**범위 외**: 다른 저장소의 설정 변경.

## 컨텍스트

`skills/orch/scripts/verification/orch-verification.ts` 의 `status` 는 기록만 읽고 `merge` 사건을 숨긴다. 설정을 켠 저장소에서만 지금 판정을 더 묻는다.

**요구사항**: REQ11

**근거 문서**: `docs/features/merge/verify-before-merge/design.md`

## 의도 메모

- 설정이 없는 저장소의 출력과 GitHub 조회 횟수는 그대로다.

## 작업 항목

### 1. 상태 조회

`carried` 가 있는 `merge` 사건을 보이고, 대상 PR 이 열려 있고 통과 상태면 지금 판정을 한 줄로 낸다.

### 2. 이 phase 를 검증하는 `skills/orch/scripts/verification/orch-verification.spec.ts`

이어 쓴 기록과 지금 판정이 보이는지, 설정이 없으면 출력이 그대로인지 본다.

### 3. 도움말, 데이터 형식, 변경 조각

도움말과 `docs/data-schema.md` 를 맞추고 변경 조각을 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/verification/orch-verification.spec.ts
node scripts/run-tests.ts --changed
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/verification/orch-verification.ts` | 수정 |
| `skills/orch/scripts/verification/orch-verification.spec.ts` | 수정 |
| `skills/orch/scripts/lib/help/verification.ts` | 수정 |
| `skills/orch/scripts/lib/help/queue.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/verification-carry-over.minor.md` | 신규 |
