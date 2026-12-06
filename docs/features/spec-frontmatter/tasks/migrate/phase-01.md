# Phase 01. 줄 형식 지시서를 YAML 프론트매터로 바꾸는 `orch spec migrate`

**Execution profile**: standard

## 목표

진행 중이거나 써 둔 줄 형식 지시서를 같은 실행 값의 YAML 지시서로 바꾼다. 요구를 켜기 전에 저장소가 옛 지시서를 옮길 길을 준다.

**범위 외**: 요구 스위치(phase 2), 공통 지시서 사본(phase 3).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/spec-frontmatter/spec.md`, `docs/features/spec-frontmatter/design.md`

- 기존 판독기: `skills/orch/scripts/lib/spec.ts`(selectionsOf, launchBranch, boardIdOf, boardNewOf, boardNoneOf, workerRoleOf, autoStepNumberOf, interimOf, permissionsOf, assignsMergeToHuman, featureStageLine, featureSpecTarget, taskFirstLine), `lib/review.ts`(reviewPrOfSpec, verifyTargetOfSpec), `lib/spec-reserve.ts`(reserveRequestsOf, BLOCK_START, BLOCK_END), `lib/last-pr.ts`(specDeclaresFollowUp), `core/auto-merge.ts`(specHold).
- 새 형식 쓰기와 검증: `lib/spec-frontmatter.ts` 의 writeSpecFrontmatter. 옛 실행 줄 탐지 legacyLines 를 내보내 지울 줄을 고른다.
- 명령 표: `lib/commands.ts` 의 spec 그룹.

## 의도 메모

- 허락 문장은 자연어라 동작 목록으로 옮길 때 추정이 섞인다(스펙 DECISION3: 이미 허락한 동작을 확인해 옮긴다). 미리보기는 추정 목록과 원문을 보여 주고, 허락 줄이 있는 지시서를 `--write` 로 쓸 때는 `--permissions` 를 명시하게 한다.
- `experiment:` 줄은 프론트매터에 칸이 없어 전환하지 않고 이유를 알린다.

## 작업 항목

### 1. `skills/orch/scripts/spec/spec-migrate.ts`

`migrateSpec(text, { permissions?, common? })` 가 `{ text | null, meta, notes, problems }` 를 낸다. 옛 판독기로 kind, branch, common, paths, worker, board, loop, permissions, pr_base, merge, reserve, follow_up, plan_handoff 를 채우고 옛 실행 줄, 공통 지시서 줄, 예약 결과 블록을 본문에서 지운다. CLI 는 기본 미리보기, `--write` 로 원자적 쓰기, 종료 코드 0 성공, 1 옮길 수 없음, 2 사용법이다.

### 2. `skills/orch/scripts/lib/commands.ts` 에 `orch spec migrate` 를 더한다.

### 3. `skills/orch/tests/spec-migrate.spec.ts`

일반 작업, 중간 과정 PR, 리뷰, PR 전 검증, 보류와 사람 머지, 번호 예약 결과, 허락 추정과 `--permissions` 요구, experiment 거절, 이미 새 형식인 파일을 확인한다. 바꾼 결과는 readSpecFrontmatter 로 frontmatter 가 되고 옛 판독기와 같은 브랜치, 허락, 보류를 낸다.

## 검증

```bash
node --test skills/orch/tests/spec-migrate.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/spec/spec-migrate.ts` | 신규 |
| `skills/orch/scripts/lib/spec-frontmatter.ts` | 수정 (옛 실행 줄 탐지 내보내기) |
| `skills/orch/scripts/lib/commands.ts` | 수정 (명령 추가) |
| `skills/orch/tests/spec-migrate.spec.ts` | 신규 |
