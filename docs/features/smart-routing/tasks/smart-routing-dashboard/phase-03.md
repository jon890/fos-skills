# Phase 03. 코디네이터 세션 토큰 판독

**Execution profile**: standard

## 목표

저장소마다 코디네이터 세션(주 checkout 에서 돌며 `orca orchestration` 을 부른 세션)의 기간 안 턴 토큰을 읽는다.

**범위 외**: worker 판독기(`lib/tokens-*.ts`)의 동작 변경. 내보낸 함수만 불러 쓴다.

## 컨텍스트

**요구사항**: REQ21

**근거 문서**: `docs/features/smart-routing/design.md` 의 "코디네이터 세션", `docs/features/smart-routing/spec.md` DECISION38

- Claude 홈과 세션 파일 목록은 `lib/tokens-claude.ts` 의 `claudeHomes`, `claudeProjectName`, `claudeSessionFiles`, Codex 홈은 `lib/tokens-codex.ts` 의 `codexHomes`, Grok 은 `lib/tokens-grok.ts` 의 `grokSessionDirs`, `grokTurns` 를 쓴다.

## 의도 메모

- 파일은 실제 경로로 한 번 읽고, 턴은 Claude `message.id`, Codex rollout 과 사건 순번, Grok 세션 id 와 턴 번호로 한 번 센다.
- 서버가 오래 돌므로 파일마다 크기와 읽은 위치를 기억해 늘어난 끝만 읽는다. 크기가 줄면 처음부터 읽는다. 쓰는 중인 마지막 줄은 다음에 다시 읽는다.
- 하위 에이전트 파일(`<세션>/subagents/agent-*.jsonl`)은 부모 세션 본문의 코디네이터 판정을 따른다. 테스트에 하위 에이전트 턴이 더해지는 사례를 넣는다.
- 설계 표는 판독기마다 `coordinatorTurns` 를 더한다고 했지만, worker 판독기 동작을 건드리지 않고 파일마다 읽은 위치를 기억하는 상태가 필요해 `lib/coordinator-tokens.ts` 한 곳에 모은다. 같은 커밋에서 `docs/features/smart-routing/design.md` 의 PR 2 표와 판독기 인터페이스를 고친다.
- 결과는 `{turns}` 또는 `{reason: "기록 없음" | "읽는 중"}` 이다.
- 한 번에 읽을 시간 상한(기본 10초)을 넘기면 남은 저장소는 "읽는 중" 이다.

## 작업 항목

### 1. `skills/orch/scripts/lib/coordinator-tokens.ts`

`createCoordinatorReader()` 가 `turns(checkout, from, until)` 를 가진 객체를 낸다. Claude 는 `assistant` 줄, Codex 는 `token_count` 누적값 증가분, Grok 은 `usage.json` 턴이다. 코디네이터 판정은 Claude 와 Codex 는 도구 호출 줄의 `orca orchestration`, Grok 은 `chat_history.jsonl` 이다.

### 2. `skills/orch/tests/coordinator-tokens.spec.ts`

임시 홈에 세 제공자 세션 파일을 만들어 기간 안 턴, `orca orchestration` 없는 세션 제외, 링크로 겹친 홈의 중복 제거, 끝에 덧붙인 줄만 다시 읽기, 쓰는 중인 마지막 줄을 본다.

## 검증

```bash
node --test skills/orch/tests/coordinator-tokens.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/coordinator-tokens.ts` | 신규 |
| `skills/orch/tests/coordinator-tokens.spec.ts` | 신규 |
| `docs/features/smart-routing/design.md` | 수정 |
