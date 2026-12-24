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

설계의 "삭제 순서" 를 따른다. 잠금(`orphans.lock`), 직전 조회, `before-cleanup`(`pass` 나 `none` 이 아니면 남긴다), 직전 조회, 빈 셸 닫기, 직전 조회, `git worktree remove --force`, `git branch -D`, `after-cleanup`, `orphan-history.jsonl` 에 끝 커밋 해시를 적고 기록 항목을 지운다. 지문에는 `assume-unchanged`, `skip-worktree` 파일의 크기와 수정 시각도 넣는다.

### 2. `checkHeldWorktrees` 에 `ORPHAN-KEPT` 줄

남김 표시한 경로는 `KEPT-LOST`, `ORPHAN-KEPT` 모두에서 빼고, 깨진 후속 검증 파일(`.broken-*`)은 그 경로를 알린다. 알림의 할 일 줄에 `orch cleanup discard` 를 더한다.

### 3. 테스트

`cleanup/discard.spec.ts`(표시, 주인, 핸들러 거부, 미리 보기 뒤 변경), `doctor/orch-doctor-orphan.spec.ts`.

### 4. 변경 조각 `skills/orch/changes/orphan-cleanup-notice.minor.md` 와 스킬 안내

## 검증

```bash
node --test skills/orch/scripts/cleanup/discard.spec.ts skills/orch/scripts/doctor/orch-doctor-orphan.spec.ts
node --test skills/orch/scripts/cleanup/cleanup-keep-lost.spec.ts skills/orch/tests/structure/help-limits.spec.ts skills/orch/tests/cli/orch-help.spec.ts
node scripts/release/check-skill-docs.ts
npx -y oxfmt@0.82.0 --check skills/orch/scripts/cleanup/discard.ts skills/orch/scripts/cleanup/discard.spec.ts skills/orch/scripts/doctor/orch-doctor-orphan.spec.ts skills/orch/scripts/doctor/orch-doctor.ts skills/orch/scripts/lib/commands.ts skills/orch/scripts/lib/help/cleanup.ts
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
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
| `skills/orch/scripts/lib/help/index.ts` | 수정 |
| `skills/orch/scripts/lib/help/notices.ts` | 수정 |
| `skills/orch/tests/structure/help-limits.spec.ts` | 수정 |
