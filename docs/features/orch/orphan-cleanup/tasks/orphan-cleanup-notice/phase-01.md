# Phase 01. 무시 파일 분류

**Execution profile**: standard

## 목표

git 이 무시하는 파일 가운데 버려도 되는 것과 남겨야 하는 것을 나눈다. 고친 `.env.local` 같은 파일이 있는 워크트리를 지울 대상으로 적지 않기 위해서다.

**범위 외**: 판정과 기록, 알림(뒤 phase).

## 컨텍스트

설계의 "무시 파일" 절이 규칙을 소유한다. `.claude/settings.local.json` 에 worker 가 더하는 규칙은 `skills/orch/scripts/worker/worktree-deny.ts` 의 DENY, ALLOW 다. 설정 키는 `skills/orch/scripts/core/config-keys.ts` 의 `CLEANUP` 표에 둔다.
git 메모리 가짜(`modules/testkit/git-memory.ts`)는 지시서 범위 밖이라 고치지 않고, 가짜가 모르는 명령은 `skills/orch/tests/fixtures/orphan-git.ts` 가 덧붙여 답한다.

**요구사항**: REQ2

**근거 문서**: `docs/features/orch/orphan-cleanup/spec.md`, `docs/features/orch/orphan-cleanup/design.md`

## 의도 메모

- 기각: 이름만 보고 폴더를 버리기. 안의 파일이 모두 무시돼 접힌 폴더(`build/.env`)가 사라진다.
- 읽지 못하면 `모름` 이다. 버릴 수 있다고 보지 않는다.

## 작업 항목

### 1. `lib/cleanup/disposable.ts`

`classifyIgnored({ worktree, main, rebuildable })` 는 `{ ok: true, keep: string[] } | { ok: false, reason }` 를 낸다. `keep` 은 남겨야 하는 상대 경로다.

### 2. `worker/worktree-deny.ts` 의 규칙 목록을 내보낸다

### 3. 설정 `cleanup.orphan.rebuildable`

### 4. 테스트 `lib/cleanup/disposable.spec.ts`

고친 `.env.local`, 무시 규칙에 없는 `build/.env`, 주 checkout 에 없는 규칙이 든 `.claude/settings.local.json`, `.orch/worker-specs/` 의 해시 폴더, 1000개 초과, 읽기 실패.

## 검증

```bash
node --test skills/orch/scripts/lib/cleanup/disposable.spec.ts
npx -y oxfmt@0.82.0 --check skills/orch/scripts/lib/cleanup/disposable.ts skills/orch/scripts/lib/cleanup/disposable.spec.ts skills/orch/tests/fixtures/orphan-git.ts skills/orch/scripts/worker/worktree-deny.ts skills/orch/scripts/core/config-keys.ts
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cleanup/disposable.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/disposable.spec.ts` | 신규 |
| `skills/orch/tests/fixtures/orphan-git.ts` | 신규 |
| `skills/orch/scripts/worker/worktree-deny.ts` | 수정 |
| `skills/orch/scripts/core/config-keys.ts` | 수정 |
| `skills/orch/scripts/core/config-schema.ts` | 수정 |
| `skills/orch/scripts/core/config-details.ts` | 수정 |
| `skills/orch/tests/fixtures/config-samples.ts` | 수정 |
| `skills/orch/tests/fixtures/config-zone-pr4-docs.json` | 수정 |
