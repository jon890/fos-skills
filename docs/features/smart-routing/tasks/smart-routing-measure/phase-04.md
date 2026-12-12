# Phase 04. 한도 주기와 작업별 한도 비율, orch routing tasks

**Execution profile**: standard

## 목표

한도 판독 값을 주기마다 쌓고, 작업마다 그 주기 한도 중 쓴 비율을 계산해 `orch routing tasks` 로 보인다. 문서와 변경 조각을 맞춘다.

**범위 외**: 화면(PR 2).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/smart-routing/spec.md`(DECISION14, DECISION28), `docs/features/smart-routing/design.md` 의 "새 상태 파일", "한도 비율 계산"

- 한도 판독은 `lib/launch-limits.ts` 의 `launchLimits`, 창 꼴은 `core/model-limits.ts` 의 `LimitWindow` 다.
- 띄우기는 `worker/launch-worker.ts` 의 `decideSettings`, 이어 띄우기는 `worker/resume-worker.ts` 다.
- 루프 단계 꼴은 `loop/steps/test-times.ts` 를 따른다.

## 의도 메모

- `launchLimits` 는 파일을 쓰지 않는다. 쓰는 쪽이 `recordLimitCycles` 를 따로 부른다.
- 계정 id 가 없는 옛 dispatch 는 그 주기 계정이 하나일 때만 그 계정으로 본다.

## 작업 항목

### 1. 한도 창에 한도 id, 판독 결과에 계정 id

`LimitWindow` 에 선택 칸 `limit` 을 더하고 Codex 는 `limit_id` 를 채운다. `launchLimits` 가 읽은 계정 id 를 돌려준다(`system-default` 포함).

### 2. `lib/limit-cycles.ts` 와 `loop/steps/limit-cycles.ts` 신규

`recordLimitCycles(repo, entries)` 가 `state/limit-cycles.json` 에 잠금 안에서 열쇠마다 큰 값을 남긴다. 루프 단계는 30분마다 읽는다. 띄우기도 읽은 뒤 부른다.

### 3. 계정 기록

띄우기 기록과 이력에 `account`, 이어 띄우기에서 계정이 바뀌면 `state/account-switches.jsonl`. 실측 기록 dispatch 에 `account`, `accounts`, `segments`.

### 4. `core/limit-share.ts` 와 `routing/routing-tasks.ts` 신규

주기마다 `max_used` 를 그 주기 작업들의 비용 비율로 나눈다. `orch routing tasks` 가 PR 마다 토큰, 비용, 한도 비율을 내고 코디네이터 몫 안내 한 줄을 붙인다. `lib/commands.ts` 에 등록한다.

### 5. 문서와 변경 조각

`docs/data-schema.md`, `skills/orch/references/agent-selection.md`, `skills/orch/changes/smart-routing-measure.minor.md`.

### 6. 테스트

`skills/orch/tests/limit-share.spec.ts`(주기 둘, 계정 둘, 계정 모르는 옛 dispatch, 초기화 전후 조각), `skills/orch/tests/limit-cycles.spec.ts`(큰 값 유지, 시 단위 열쇠), `skills/orch/tests/routing-tasks.spec.ts`(출력과 한도 모름).

## 검증

```bash
node --test skills/orch/tests/limit-share.spec.ts skills/orch/tests/limit-cycles.spec.ts skills/orch/tests/routing-tasks.spec.ts skills/orch/tests/lib-routing-log.spec.ts
node scripts/run-tests.ts --changed --list
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/model-limits.ts` | 수정 |
| `skills/orch/scripts/lib/codex-limits.ts` | 수정 |
| `skills/orch/scripts/lib/launch-limits.ts` | 수정 |
| `skills/orch/scripts/lib/limit-cycles.ts` | 신규 |
| `skills/orch/scripts/loop/steps/limit-cycles.ts` | 신규 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/resume-worker.ts` | 수정 |
| `skills/orch/scripts/lib/launched.ts` | 수정 |
| `skills/orch/scripts/lib/routing-log.ts` | 수정 |
| `skills/orch/scripts/core/limit-share.ts` | 신규 |
| `skills/orch/scripts/routing/routing-tasks.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/references/agent-selection.md` | 수정 |
| `skills/orch/changes/smart-routing-measure.minor.md` | 신규 |
| `skills/orch/tests/limit-share.spec.ts` | 신규 |
| `skills/orch/tests/limit-cycles.spec.ts` | 신규 |
| `skills/orch/tests/routing-tasks.spec.ts` | 신규 |
