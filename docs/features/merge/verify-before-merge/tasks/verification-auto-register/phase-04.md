# Phase 04. 준비됨 보고의 검증 선택

**Execution profile**: deep

## 목표

`orch worker report --ready <PR> --verification needed|not-needed` 가 선택과 등록을 한 번에 저장한 뒤 메시지를 보낸다. 옵션이 없으면 지금과 같다.

**범위 외**: 선택을 강제하는 일과 선택 알림(5번 PR).

## 컨텍스트

`worker/worker-report.ts` 의 `main` 은 HEAD 와 계획 폴더를 확인한 뒤 메시지를 보낸다. 저장은 그 사이에 한다.
`needed` 는 대기, 진행, 통과, 실패, 중단에는 묶고 취소 뒤에는 새 검증을 연다.

**요구사항**: REQ1, REQ10

**근거 문서**: `docs/features/merge/verify-before-merge/spec.md`, `docs/features/merge/verify-before-merge/design.md` 의 "준비됨 보고"

## 의도 메모

- 저장에 실패하면 보내지 않고 1 로 끝난다. 저장 뒤 전송에 실패하면 기록은 남고, 같은 명령을 다시 실행해도 사건이 늘지 않는다.
- `not-needed` 는 이미 있는 검증을 바꾸지 않는다. 막힌 검증이 있으면 그 사실과 `다음:` 줄을 낸다.

## 작업 항목

### 1. `worker/worker-report.ts` 의 `--verification`

`--ready` 와 함께일 때만 받는다. 값이 둘 가운데 하나가 아니면 2 로 끝난다.

### 2. 도움말과 공통 지시서 틀

`lib/help/worker.ts` 의 `REPORT` 에 옵션을 더하고, `skills/orch/templates/spec-common.md` 의 준비됨 규칙이 이 옵션을 쓰게 한다.

### 3. `worker/worker-report.spec.ts`

`needed`, `not-needed`, 옵션 없음, 같은 명령의 재실행, 저장 실패 때 전송하지 않는 것, 전송 실패 뒤 재실행을 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/worker/worker-report.spec.ts skills/orch/tests/structure/help-limits.spec.ts skills/orch/tests/structure/docs-contract.spec.ts
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/worker/worker-report.ts` | 수정 |
| `skills/orch/scripts/worker/worker-report.spec.ts` | 수정 |
| `skills/orch/scripts/lib/help/worker.ts` | 수정 |
| `skills/orch/templates/spec-common.md` | 수정 |
| `skills/orch/scripts/lib/verification/register.ts` | 수정 |
