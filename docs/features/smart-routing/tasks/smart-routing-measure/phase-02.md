# Phase 02. 제공자별 토큰 판독기와 Grok 토큰

**Execution profile**: standard

## 목표

제공자마다 판독기 하나를 등록표에 더하는 구조로 바꾸고, Codex 4배 판독을 고치고, Claude 하위 에이전트와 Grok 토큰을 센다.

**범위 외**: 코디네이터 세션 판독(`coordinatorTurns`, PR 2).

## 컨텍스트

**요구사항**: REQ1, REQ2

**근거 문서**: `docs/features/smart-routing/spec.md`(DECISION39, DECISION40), `docs/features/smart-routing/design.md` 의 "토큰 판독기", "실측 기록 칸"

- 지금 판독은 `skills/orch/scripts/lib/session-tokens.ts` 의 `claudeTokens`, `codexTokens` 다. `lib/routing-log.ts` 의 `fromSessions` 가 부른다.
- `codexTokens` 는 Codex 홈 넷의 `sessions` 가 같은 실제 폴더라 같은 rollout 을 여러 번 더한다.

## 의도 메모

- 기록 파일은 고치지 않는다. 옛 Codex 기록은 읽을 때 `state/codex-token-factor.json` 값으로 나눈다.
- 제공자가 섞인 옛 PR 은 Codex 몫만 나눌 수 없어 토큰 기록 없음으로 본다.

## 작업 항목

### 1. 판독기 파일

- `lib/session-tokens.ts`: `Tokens`, `Window`, `TokenReader`, `READERS`, `sessionTokens(agent, w)`, `SLACK_MS` 만 남긴다.
- `lib/tokens-claude.ts`: 옛 `claudeTokens` 를 옮기고 `<세션>/subagents/agent-*.jsonl` 도 같은 기간으로 더한다. 파일은 실제 경로로 한 번 읽는다. `claudeModelOf`, `claudeProjectName` 도 옮긴다.
- `lib/tokens-codex.ts`: rollout 실제 경로로 한 번만 센다.
- `lib/tokens-grok.ts`: `GROK_HOME` 또는 `~/.grok` 의 `sessions/<인코딩 경로>/<세션>/usage.json` 에서 `endedAt` 이 기간 안인 턴을 더한다. 입력은 `inputTokens - cachedReadTokens`, 없는 항목은 `null`.

### 2. `lib/codex-token-factor.ts` 신규

이 맥의 Codex 홈 가운데 `sessions` 실제 경로가 같은 홈 수를 처음 읽을 때 `state/codex-token-factor.json` 에 남기고 그 뒤로는 읽기만 한다.

### 3. `core/task-cost.ts` 의 토큰 정규화

`recordTokens(record, factor)`: `tokens_reader` 가 없고 `tokens_source` 가 `session` 이고 모든 dispatch 가 Codex 면 토큰을 factor 로 나눈다. 섞였으면 `null`. 집계 명령이 이 값을 쓴다.

### 4. `lib/routing-log.ts`

`fromSessions` 가 dispatch 마다 `dispatches[].tokens`, `dispatches[].tokens_source` 를 남기고, 새 기록에 `tokens_reader: 2` 를 단다.

### 5. 테스트

`skills/orch/tests/lib-session-tokens.spec.ts` 신규: 링크로 겹친 홈 둘, 하위 에이전트 파일, Grok `usage.json`(빠진 항목 null), 등록표에 없는 제공자. `lib-routing-log.spec.ts` 에 dispatch 토큰과 `tokens_reader`, `routing-report.spec.ts` 에 옛 Codex 보정과 섞인 PR.

## 검증

```bash
node --test skills/orch/tests/lib-session-tokens.spec.ts skills/orch/tests/lib-routing-log.spec.ts skills/orch/tests/routing-report.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/session-tokens.ts` | 수정 |
| `skills/orch/scripts/lib/tokens-claude.ts` | 신규 |
| `skills/orch/scripts/lib/tokens-codex.ts` | 신규 |
| `skills/orch/scripts/lib/tokens-grok.ts` | 신규 |
| `skills/orch/scripts/lib/codex-token-factor.ts` | 신규 |
| `skills/orch/scripts/core/task-cost.ts` | 수정 |
| `skills/orch/scripts/lib/routing-log.ts` | 수정 |
| `skills/orch/tests/lib-session-tokens.spec.ts` | 신규 |
| `skills/orch/tests/lib-routing-log.spec.ts` | 수정 |
| `skills/orch/tests/routing-report.spec.ts` | 수정 |
