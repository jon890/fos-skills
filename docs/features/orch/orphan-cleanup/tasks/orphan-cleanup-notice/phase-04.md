# Phase 04. 기록과 정리 단계

**Execution profile**: standard

## 목표

`cleanup sweep --orphans` 가 판정을 `orphans.json` 에 적고, 유예가 지난 지울 대상에 `would_delete_at` 을 적는다. 루프는 주 Run 차례에 알림 대상을 `ORPHAN-KEPT` 하나로 보낸다.

**범위 외**: 실제 삭제와 터미널 닫기(PR 2).

## 컨텍스트

상태 파일은 `lib/state-layout.ts` 의 `stateFile` 로만 열고 이름은 `lib/state-folders.ts` 의 `STATE_FOLDERS` 에 더한다. 루프는 `loop/steps/cleanup.ts` 의 `sweepRuns`, 알림은 `lib/coordinator/run-notice.ts` 의 `sendNotice`, 할 일 줄은 `lib/help/notices.ts` 다.

**요구사항**: REQ3, REQ4

**근거 문서**: `docs/features/orch/orphan-cleanup/spec.md`, `docs/features/orch/orphan-cleanup/design.md`

## 의도 메모

- 새 단계는 워크트리, 브랜치, 터미널을 지우거나 닫지 않는다.
- 알림은 보내기에 성공했을 때만 `notified_at` 을 적는다.

## 작업 항목

### 1. `lib/cleanup/orphan-record.ts`

유예 24시간, 멈춤 1시간, 지문, 항목 삭제, 이력 `orphan-history.jsonl`, 잠금 `orphans.lock`.

### 2. `cleanup/steps/orphans.ts` 와 `--orphans`

Run 범위 제한 실행은 건너뛴다. `--apply` 가 없으면 적지 않고 줄만 낸다.

### 3. `loop/steps/orphan-notice.ts` 의 알림

### 4. 테스트

`lib/cleanup/orphan-record.spec.ts`, `cleanup/cleanup-sweep-orphan-notice.spec.ts`, `loop/steps/orphan-notice.spec.ts`(전송 실패 뒤 재전송, 새 주인 뒤 다시 알림, Run 없음).

### 5. `docs/data-schema.md` 에 새 상태 파일

## 검증

```bash
node --test skills/orch/scripts/lib/cleanup/orphan-record.spec.ts skills/orch/scripts/cleanup/cleanup-sweep-orphan-notice.spec.ts skills/orch/scripts/loop/steps/orphan-notice.spec.ts
node --test skills/orch/scripts/lib/state-layout.spec.ts skills/orch/tests/structure/docs-contract.spec.ts
npx -y oxfmt@0.82.0 --check skills/orch/scripts/lib/cleanup/orphan-record.ts skills/orch/scripts/lib/cleanup/orphan-record.spec.ts skills/orch/scripts/cleanup/steps/orphans.ts skills/orch/scripts/cleanup/cleanup-sweep-orphan-notice.spec.ts skills/orch/scripts/loop/steps/orphan-notice.ts skills/orch/scripts/loop/steps/orphan-notice.spec.ts skills/orch/scripts/cleanup/cleanup-sweep.ts skills/orch/scripts/cleanup/steps/cli.ts skills/orch/scripts/cleanup/steps/context.ts skills/orch/scripts/cleanup/steps/shared.ts skills/orch/scripts/loop/steps/cleanup.ts skills/orch/scripts/lib/state-folders.ts skills/orch/scripts/lib/help/cleanup.ts skills/orch/scripts/lib/help/notices.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cleanup/orphan-record.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/orphan-record.spec.ts` | 신규 |
| `skills/orch/scripts/cleanup/steps/orphans.ts` | 신규 |
| `skills/orch/scripts/cleanup/cleanup-sweep-orphan-notice.spec.ts` | 신규 |
| `skills/orch/scripts/loop/steps/orphan-notice.ts` | 신규 |
| `skills/orch/scripts/loop/steps/orphan-notice.spec.ts` | 신규 |
| `skills/orch/scripts/cleanup/cleanup-sweep.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/cli.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/context.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/shared.ts` | 수정 |
| `skills/orch/scripts/loop/steps/cleanup.ts` | 수정 |
| `skills/orch/scripts/lib/state-folders.ts` | 수정 |
| `skills/orch/scripts/lib/help/cleanup.ts` | 수정 |
| `skills/orch/scripts/lib/help/notices.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
