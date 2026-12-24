# Phase 05. 버리는 명령과 진단 목록

**Execution profile**: standard

## 목표

`orch cleanup discard` 가 사라질 것을 먼저 보이고 `--confirm <지문>` 일 때만 지운다. `orch doctor` 는 남은 것을 경로마다 한 번 낸다.

**범위 외**: 빈 셸 닫기(REQ5, PR 2).

## 컨텍스트

설계의 "명령" 절이 규칙을 소유한다. 진단은 `doctor/orch-doctor.ts` 의 `checkHeldWorktrees` 를 넓히고 `KEPT-LOST` 줄 형식을 유지한다(설계 DECISION4).

**요구사항**: REQ4, REQ7

**근거 문서**: `docs/features/orch/orphan-cleanup/spec.md`, `docs/features/orch/orphan-cleanup/design.md`

## 의도 메모

- 미리 보기 뒤 파일이나 커밋이 바뀌면 지문이 달라 거부한다.
- stash 는 지우지 않는다.

## 작업 항목

### 1. `cleanup/discard.ts`

### 2. `checkHeldWorktrees` 에 `ORPHAN-KEPT` 줄

### 3. 테스트

`cleanup/discard.spec.ts`, `doctor/orch-doctor-orphan.spec.ts`.

### 4. 변경 조각 `skills/orch/changes/orphan-cleanup-notice.minor.md` 와 스킬 안내

## 검증

```bash
node --test skills/orch/scripts/cleanup/discard.spec.ts skills/orch/scripts/doctor/orch-doctor-orphan.spec.ts
node --test skills/orch/scripts/cleanup/cleanup-keep-lost.spec.ts skills/orch/tests/structure/help-limits.spec.ts skills/orch/tests/cli/orch-help.spec.ts
node scripts/release/check-skill-docs.ts
npx -y oxfmt@0.82.0 --check skills/orch/scripts/cleanup/discard.ts skills/orch/scripts/cleanup/discard.spec.ts skills/orch/scripts/doctor/orch-doctor-orphan.spec.ts skills/orch/scripts/doctor/orch-doctor.ts skills/orch/scripts/lib/commands.ts skills/orch/scripts/lib/help/cleanup.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/cleanup/discard.ts` | 신규 |
| `skills/orch/scripts/cleanup/discard.spec.ts` | 신규 |
| `skills/orch/scripts/doctor/orch-doctor-orphan.spec.ts` | 신규 |
| `skills/orch/scripts/doctor/orch-doctor.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/scripts/lib/help/cleanup.ts` | 수정 |
| `skills/orch/changes/orphan-cleanup-notice.minor.md` | 신규 |
