# 실측 모델 추천과 작업별 비용 화면 기술 설계

확인한 [기능 스펙](spec.md)을 스펙의 PR 셋으로 나눠 구현한다.
PR 1 은 기록을 보강하고 비용과 한도 비율 계산을 만든다. PR 2 는 그 계산을 읽는 로컬 화면을 띄운다. PR 3 은 후보 점수와 지시서 검사 알림을 더한다.
새 기록 칸은 그 칸을 처음 쓰는 요구사항의 PR 이 더한다. 옛 기록은 새 칸이 없어도 읽히고, 값을 모르는 칸은 0 이 아니라 "모름" 으로 보인다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 제공자마다 토큰 판독기를 같은 인터페이스(`TokenReader`)로 두고 등록표 하나에서 고른다. Claude 세션 본문 판독은 옮기기만 하고 계산을 바꾸지 않는다. Codex 는 같은 rollout 을 한 번만 읽게 고치고(스펙 DECISION39), Claude 는 하위 에이전트 파일을 더한다(스펙 DECISION40). 새 기록에는 판독 버전 `tokens_reader: 2` 를 남겨 옛 기록과 구분한다 |
| REQ2 | Grok 판독기가 `~/.grok/sessions/<인코딩한 경로>/<세션>/usage.json` 의 턴별 사용량을 읽는다. 받은 항목만 채우고 없는 항목은 `null` 이다 |
| REQ3 | 실측 기록 수집이 이미 읽는 PR 리뷰와 댓글에서 설정한 리뷰 출처의 리뷰를 모두 세어 `review_rounds` 와 `reviews` 목록을 남긴다 |
| REQ4 | 단가표 `skills/orch/references/model-prices.md` 를 두고, 집계와 화면이 같은 판독 함수로 읽는다. 옛 가격 판독과 캐시 배수 상수, 계열 추정 단가를 없앤다 |
| REQ5 | 한도 판독 값을 초기화 주기마다 최댓값으로 쌓는 `limit-cycles.json` 을 두고, 주기마다 늘어난 % 를 그 주기 작업들의 비용 비율로 나눈다. PR 1 은 새 명령 `orch routing tasks` 로 PR 마다 값을 보인다 |
| REQ6 | `orch dashboard` 가 `node:http` 서버를 `127.0.0.1` 의 7788 포트(또는 `--port`)에 전경으로 띄운다 |
| REQ7 | 서버는 GET 과 HEAD 를 받고 파일을 쓰지 않는다. 기록을 함께 쓰고, GitHub 는 기록에 없는 작업 제목을 읽을 때만 부른다 |
| REQ8 | Orca 에 등록된 저장소(`orca repo list`)의 orch 루트마다 기록을 읽는다. 기록 파일이 없으면 "기록 없음" 이다 |
| REQ9 | 화면 위의 저장소와 기간 고르기를 API 질의 인자로 넘기고, 모든 탭이 같은 인자로 계산한다. 한도 카드는 이 인자를 받지 않는다 |
| REQ10 | 개요 API 가 기간 안의 끝난 작업으로 카드 값을 계산한다. 머지까지 걸린 시간은 DECISION37 의 값을 쓴다 |
| REQ11 | 후보 실측 값 계산(`core/routing-candidates.ts`)을 PR 2 에 두고 탭이 그 값을 보인다. 순위와 판정은 PR 3 의 점수 계산이 들어오면 같은 탭이 함께 보인다 |
| REQ12 | 작업 API 가 진행 중인 작업(정리 때 지워지는 띄우기 기록 `state/launched-workers/` 가운데 PR 을 만드는 dispatch)과 기간 안의 끝난 작업을 저장소별로 묶어 낸다 |
| REQ13 | 실측 기록에 단계별 시각(`events`)을 남기고, 진행 중인 작업은 펼칠 때 Orca 메일함을 읽어 같은 꼴로 만든다 |
| REQ14 | 진단 계산(`core/token-diagnosis.ts`)이 네 패턴을 판정한다. 로컬 테스트 시간과 한도 멈춤은 PR 2 가 새로 남기는 기록에서 읽는다 |
| REQ15 | 화면에 보내는 값은 숫자 또는 이유가 붙은 빈 값이다. 합계와 평균은 값이 있는 작업만으로 내고 빠진 수를 함께 낸다 |
| REQ16 | `orch routing recommend --row <행>` 이 PR 2 의 후보 값에 PR 3 의 점수와 판정을 붙여 한 줄씩 낸다 |
| REQ17 | 점수 계산(`core/routing-score.ts`)이 품질 하한을 넘은 후보만 DECISION21 의 합으로 줄 세운다 |
| REQ18 | 같은 계산이 순위를 받지 못한 후보에 DECISION17 의 판정 하나를 붙여 함께 낸다 |
| REQ19 | `spec-lint` 의 선택 검사가 같은 점수 계산을 불러, 고른 후보가 한도가 남은 1등이 아니면 경고 한 줄을 낸다 |
| REQ20 | 띄울 때 지시서의 `worker.reason` 과 그때의 1등 후보를 띄우기 이력에 남기고, 실측 기록이 dispatch 마다 옮긴다 |
| REQ21 | 코디네이터 세션 판독(`lib/coordinator-tokens.ts`)이 저장소 주 checkout 에서 돈 에이전트 세션 가운데 Orca orchestration 명령을 쓴 세션의 턴 토큰을 기간별로 더한다 |

## 책임과 경계

새 순수 계산은 `skills/orch/scripts/core/` 에 두고 파일과 명령 호출은 `lib/` 가 맡는다. core 경계 검사(`skills/orch/tests/core-boundary.spec.ts`)가 이 방향을 지킨다.
기록을 쓰는 곳은 PR 마무리와 정리(`lib/routing-log.ts`), 띄우기와 이어 띄우기(`worker/launch-worker.ts`, `orch worker resume`), 상주 루프의 한도 주기 단계와 멈춤 단계, 무거운 검사 대기열(`slot/heavy-slot.ts`)이다. 화면, 추천 명령, 지시서 검사는 읽기만 한다.
한도 판독(`launchLimits`)은 지금처럼 값만 돌려주고 파일을 쓰지 않는다. 한도 주기는 쓰는 곳이 판독 결과를 받아 `recordLimitCycles(repo, ...)` 를 따로 불러 남긴다.
모델 이름 맞추기(`FAMILY_IDS`, `canonicalModel`)와 계열, 세대 비교(`sameFamily`, 띄우기의 `sameWorker`)는 core 계산이 쓰므로 PR 1 에서 `core/model-names.ts` 로 옮기고 lib 는 다시 내보낸다.

### PR 1. 측정 보강

| 경계 | 바꿀 곳 |
| --- | --- |
| 토큰 판독 | [session-tokens.ts](../../../skills/orch/scripts/lib/session-tokens.ts)를 `TokenReader` 타입과 등록표, `sessionTokens(agent, window)` 만 남기는 파일로 줄인다. Claude 와 Codex 판독은 `lib/tokens-claude.ts`, `lib/tokens-codex.ts` 로 옮기고, `lib/tokens-grok.ts` 를 더한다. `claudeModelOf` 는 Claude 판독 파일로 옮기고 이름을 유지한다. 모든 판독기는 세션 파일을 실제 경로로 한 번만 읽는다 |
| 옛 Codex 기록 보정 | 새 `lib/codex-token-factor.ts` 가 이 맥의 Codex 홈 가운데 `sessions` 실제 경로가 같은 홈 수를 처음 읽을 때 `state/codex-token-factor.json` 에 `{factor, measured_at}` 로 한 번 남긴다. 읽는 쪽(`core/task-cost.ts` 의 토큰 정규화)은 `tokens_reader` 가 없고 `tokens_source` 가 `session` 이며 모든 dispatch 가 Codex 인 기록의 토큰만 이 값으로 나눈다. 옛 기록은 PR 합계 하나만 있어, Claude 와 Codex 가 섞인 옛 PR 은 Codex 몫만 나눌 수 없다. 그런 기록은 보정하지 않고 "토큰 기록 없음" 으로 다뤄 비용 계산에서 뺀다. Orca 사용량 파일에서 읽은 기록(`orca-usage`)은 Codex 홈을 돌지 않아 중복이 없으므로 나누지 않는다. 기록 파일은 고치지 않는다 |
| dispatch 별 토큰 | [routing-log.ts](../../../skills/orch/scripts/lib/routing-log.ts)의 `fromSessions` 가 dispatch 마다 읽은 값을 `dispatches[].tokens` 로도 남긴다. PR 의 `tokens` 합은 지금과 같은 규칙(하나라도 못 읽으면 `null`)이다 |
| 리뷰 회차 | 같은 파일의 `reviews()` 가 출처마다 첫 리뷰만 고르던 목록에서 모든 리뷰를 세어 `review_rounds` 와 `reviews` 를 함께 낸다. 첫 리뷰 판정은 그대로 둔다 |
| 단가표 | 새 `references/model-prices.md` 와 판독 `lib/model-prices.ts` 를 둔다. [routing-report.ts](../../../skills/orch/scripts/lib/routing-report.ts)의 `readPrices`, `CACHE_READ`, `CACHE_WRITE`, `pricedModel` 을 없애고 비용 계산을 `core/task-cost.ts` 로 옮긴다. `canonicalModel` 의 계열 이름 합치기는 남긴다 |
| 한도 주기 기록 | `lib/limit-cycles.ts` 의 `recordLimitCycles` 가 한도 판독 결과를 `state/limit-cycles.json` 에 더한다. 부르는 곳은 [launch-worker.ts](../../../skills/orch/scripts/worker/launch-worker.ts)가 [launch-limits.ts](../../../skills/orch/scripts/lib/launch-limits.ts)로 한도를 읽은 뒤와 상주 루프의 새 단계 `loop/steps/limit-cycles.ts`(30분마다)다. 판독 결과 창에 한도 id 를 더해 Codex 의 모델별 한도가 기본 한도와 섞이지 않게 한다 |
| 계정 기록 | 띄울 때 고른 계정 id 를 띄우기 기록과 이력의 `account` 에 남긴다. 시스템 기본 계정은 `system-default` 로 적고, `null` 은 모름만 뜻한다. `orch worker resume` 이 다른 계정으로 이어 띄우면 `state/account-switches.jsonl` 에 남긴다. 실측 기록은 dispatch 마다 계정과 바뀐 시각을 옮긴다 |
| 한도 비율 계산 | `core/limit-share.ts` 가 주기 기록과 작업 비용으로 작업마다 비율을 낸다 |
| 보기 | 새 명령 `routing/routing-tasks.ts`(`orch routing tasks`)가 PR 마다 토큰, 비용, 한도 비율을 한 줄씩 내고 코디네이터 몫 안내 한 줄을 붙인다. [commands.ts](../../../skills/orch/scripts/lib/commands.ts)에 등록한다 |

### PR 2. 로컬 대시보드

| 경계 | 바꿀 곳 |
| --- | --- |
| 서버 | 새 `dashboard/orch-dashboard.ts` 가 인자, 포트, 요청 처리와 종료를 맡는다. 화면은 같은 폴더의 `page.html` 한 파일(인라인 스크립트와 스타일, 외부 주소 없음)이다 |
| 화면 데이터 | 새 `lib/dashboard-data.ts` 가 저장소 목록, 기록 읽기, 세션 판독, 한도 판독을 모아 탭마다 JSON 을 만든다. 계산은 core 의 함수를 부른다 |
| 계산 | `core/routing-candidates.ts`(후보별 실측 값), `core/token-diagnosis.ts`(진단 패턴), `core/task-timeline.ts`(처리 로그 정렬)를 더한다 |
| 처리 로그 기록 | `routing-log.ts` 의 `messages()` 와 CI 조회가 이미 읽는 시각을 `events` 로 남기고, 머지까지 대기 시간을 계산한다 |
| 로컬 테스트 시간 | [heavy-slot.ts](../../../skills/orch/scripts/slot/heavy-slot.ts)가 실행을 마칠 때 그 워크트리 저장소의 `state/local-checks.jsonl` 에 한 줄을 더한다 |
| 한도 멈춤 | [stalls.ts](../../../skills/orch/scripts/loop/steps/stalls.ts)가 `WORKER-LIMITED` 를 알릴 때 `state/limit-stops.jsonl` 에 한 줄을 더한다 |
| 코디네이터 세션 | `lib/coordinator-tokens.ts` 가 판독기 파일의 홈과 경로 함수를 불러 세 제공자의 코디네이터 턴을 저장소마다 모은다. 서버가 파일마다 읽은 위치를 기억해야 해서 worker 판독기(`TokenReader`)에 넣지 않고 이 파일 한 곳에 둔다 |
| 명령 | `commands.ts` 에 `orch dashboard` 를 등록한다 |

### PR 3. 추천 점수와 지시서 검사 연동

| 경계 | 바꿀 곳 |
| --- | --- |
| 점수 | 새 `core/routing-score.ts` 가 후보 값에 판정과 점수, 순위를 붙인다 |
| 추천 명령 | 새 `routing/routing-recommend.ts`(`orch routing recommend`)가 모든 등록 저장소의 기록과 지금 한도로 계산해 낸다 |
| 지시서 검사 | [spec-lint.ts](../../../skills/orch/scripts/spec/spec-lint.ts)의 선택 검사가 1등과 다르면 경고 한 줄을 낸다. 종료 코드에 넣지 않는다 |
| 이유와 1등 기록 | [launch-worker.ts](../../../skills/orch/scripts/worker/launch-worker.ts)가 띄우기 이력에 `reason` 과 `recommended` 를 남기고 `routing-log.ts` 가 옮긴다 |
| 화면 | `dashboard-data.ts` 의 추천 탭과 작업 줄이 순위, 판정, 이유를 보인다 |

## 인터페이스와 데이터

### 토큰 판독기

```ts
type Tokens = { input: number | null; output: number | null; cache_read: number | null; cache_write: number | null }
type Window = { worktree: string; from: number; until: number }
type Turn = { at: number; model: string | null; tokens: Tokens }
type TokenReader = {
  dispatch(w: Window): Tokens | null              // PR 1. 지금 sessionTokens 와 같은 뜻
}
// PR 2 의 코디네이터 판독은 lib/coordinator-tokens.ts 의 turns(checkout, from, until, deadline) 이다
const READERS: Record<'claude' | 'codex' | 'grok', TokenReader>
```

- 항목이 `null` 이면 그 제공자가 주지 않은 값이다. Claude 와 Codex 는 지금처럼 네 항목을 숫자로 채운다. Codex 의 캐시 쓰기는 지금 기록과 같게 0 으로 둔다.
- Claude worker 판독은 세션 본문(`<세션>.jsonl`)에 더해 그 세션의 `subagents/agent-*.jsonl` 에서 같은 기간의 응답을 더한다. 코디네이터 판독과 같은 규칙이다.
- Codex 판독은 홈마다 같은 날짜 폴더를 다시 보던 것을 rollout 실제 경로로 한 번만 센다.
- 옛 Codex 기록의 보정 값은 한 번 잰 값을 고정한다. 나중에 계정을 더해 홈 수가 바뀌어도 옛 기록의 나눗셈이 바뀌지 않게 하려는 것이다. Orca 계정을 이 기록 사이에 늘렸으면 그 앞 기록은 덜 나뉜다. PR 1 은 rollout 이 남은 옛 기록마다 옛 판독 값과 새 판독 값의 비율을 재서 보정 값과 다른 PR 수를 PR 본문에 적는다.
- 판독기를 더할 때 고치는 곳은 새 파일과 등록표 한 줄이다. `collectTokens` 와 Orca 사용량 대체 경로는 바꾸지 않는다. Orca 사용량 파일은 Claude 와 Codex 만 있어 Grok 은 세션 판독이 실패하면 `unavailable` 이다.
- Grok 판독: 홈은 `GROK_HOME`, 없으면 `~/.grok` 이다. `sessions/` 아래 폴더 이름을 URL 디코딩한 경로가 워크트리 실제 경로와 같은 폴더의 세션마다 `usage.json` 의 `turns[]` 가운데 `endedAt` 이 기간 안인 턴을 더한다. `inputTokens` 는 캐시 읽기를 포함한 값이라 입력은 `inputTokens - cachedReadTokens` 다(2026-12-11 실측, 세션 하나에서 입력 9,196,609 중 캐시 읽기 8,809,088). 필드가 없으면 그 항목은 `null` 이다.
- Grok 의 턴은 모델 호출 수십 번을 묶은 굵은 단위다(2026-12-11 실측, 턴 하나에 호출 33번). dispatch 기간을 걸치는 턴은 `endedAt` 이 든 쪽에 통째로 넣는다. 끝나지 않은 턴은 `usage.json` 에 없어서 진행 중인 Grok 작업은 첫 턴이 끝날 때까지 "기록 없음" 이다.
- Grok `usage.json` 의 모델 id 는 `grok-4.7-build` 처럼 띄울 때 이름(`grok-4.7`) 뒤에 꼬리가 붙는다. `canonicalModel` 이 이 꼬리를 떼어 단가표 열쇠와 맞춘다.
- 토큰 기록이 없는 PR 이 생기는 경우와 이유 값(`tokens_source`)은 지금 규칙을 따른다.

### 코디네이터 세션

DECISION38 의 세션을 아래처럼 찾는다(2026-12-11 이 맥 실측).

| 제공자 | 세션 파일 | 기간 안의 턴 |
| --- | --- | --- |
| Claude | 각 Claude 홈(`CLAUDE_CONFIG_DIR`, `~/.claude`, Orca 프로필의 `home`)의 `projects/<주 checkout 경로를 바꾼 이름>/<세션>.jsonl` 과 그 세션의 `subagents/agent-*.jsonl` | `assistant` 줄의 `message.id` 마다 한 턴. 시각과 모델은 그 줄의 값 |
| Codex | 각 Codex 홈의 `sessions/` 아래 `session_meta.cwd` 가 주 checkout 인 rollout | `token_count` 사건마다 누적값(`total_token_usage`)이 앞 사건보다 늘어난 만큼이 그 사건 시각의 사용량이다. 늘지 않은 사건은 턴으로 세지 않는다. 같은 누적값을 다시 낸 사건이 있어(2026-12-11 rollout 하나에서 24건 중 6건) `last_token_usage` 를 더하면 두 번 센다. worker 판독도 누적값을 쓴다 |
| Grok | `sessions/<주 checkout 인코딩>/<세션>/usage.json` | `turns[]` 하나가 한 턴. 시각은 `endedAt` 이다 |

- 코디네이터 세션으로 세는 것은 위 파일 가운데 `orca orchestration` 을 부른 도구 호출이 한 번이라도 있는 세션이다. Claude 와 Codex 는 세션 파일의 도구 호출 줄에서, Grok 은 같은 세션 폴더의 `chat_history.jsonl` 에서 찾는다. 주 checkout 에서 연 다른 세션(짧은 질문)은 빠진다. worker 는 워크트리에서 돌아 주 checkout 경로에 남지 않는다.
- 중복: Orca 프로필 다섯 개의 `projects` 가 `~/.claude/projects` 를 가리키는 링크라 같은 파일이 여러 경로로 보인다(2026-12-11 실측). 파일은 실제 경로로 한 번만 읽고, 턴은 Claude `message.id`, Codex 는 rollout 파일과 사건 순번, Grok 은 세션 id 와 턴 번호로 한 번만 센다. 계정을 바꿔 이어 연 세션이 다른 홈에 복사돼도 같은 id 라 두 번 세지 않는다.
- 비용은 턴마다 그 턴의 모델 단가로 계산해 더한다. 모델 단가가 없으면 그 턴은 "단가 없음" 으로 세고 비용 합계에서 뺀 수를 함께 보인다(REQ15).
- 세션 파일은 수십 MB 다(2026-12-11 실측 최대 54 MB). 서버는 파일마다 실제 경로, 크기, 수정 시각과 마지막으로 읽은 위치를 기억하고 늘어난 끝부분만 다시 읽는다. 크기가 줄었으면 처음부터 다시 읽는다.

### 단가표

`skills/orch/references/model-prices.md` 의 `## 단가` 표 하나를 읽는다.

| 칸 | 뜻 |
| --- | --- |
| 모델 id | 실측 기록의 `effective.model` 을 `canonicalModel` 로 맞춘 값(`claude-opus-5-5`, `gpt-6.2-sol`, `grok-4.7`) |
| 입력, 출력, 캐시 읽기, 캐시 쓰기 | 1M 토큰당 달러. 그 제공자가 따로 받지 않는 항목은 `-` 다 |
| 확인한 날 | `YYYY-MM-DD` |
| 출처 | 공식 가격 문서 주소 |

- 비용은 항목마다 토큰 수와 단가를 곱해 더한다. 토큰이 `null` 인 항목과 단가가 `-` 인 항목은 더하지 않는다. 토큰은 있는데 단가 칸이 비었거나 표에 모델이 없으면 그 작업 비용은 "단가 없음" 이다.
- 처음 값은 지금 [orch-routing 근거](../orch-routing/evidence.md#비교-근거)의 입력과 출력 단가, 코드의 캐시 읽기 배수, 캐시 쓰기 1.25 배를 옮겨 만든다. 캐시 쓰기 1.25 배는 추정이라 출처 칸에 그렇게 적는다. Grok 단가는 공식 값을 확인한 뒤에만 넣는다.
- 집계 명령의 비용도 이 표를 읽는다. 계열 이름으로 다른 세대 단가를 쓰던 추정은 없앤다. 그래서 표에 없는 Codex 모델의 비용이 기존 집계에서 빈 값으로 바뀐다(스펙 REQ4).

### 실측 기록 칸

[orch-routing 기록 항목](../orch-routing/spec.md#기록-항목)에 칸을 더한다. 옛 칸의 뜻은 바꾸지 않는다.

| PR | 칸 | 값 |
| --- | --- | --- |
| 1 | `tokens_reader` | 판독 버전. 이 칸이 있으면 2 이고, 없는 옛 기록의 Codex 토큰은 보정해 읽는다 |
| 1 | `dispatches[].tokens`, `dispatches[].tokens_source` | 그 dispatch 의 토큰과 읽은 곳. 세션 판독이 아니면 `null` |
| 1 | `dispatches[].segments` | 한도 초기화 시각에서 나눈 조각마다 `{from, until, tokens}`. 초기화를 걸치지 않으면 조각 하나다 |
| 1 | `dispatches[].account` | 띄울 때 고른 계정 id. 모르면 `null` |
| 1 | `review_rounds` | 설정한 리뷰 출처의 리뷰 수. 표 출처는 표나 크기 꼴이 든 리뷰와 댓글, 배지 출처는 PR 리뷰와 "문제 없음" 댓글을 센다. 읽지 못하면 `null` |
| 1 | `reviews` | 리뷰마다 `{source, at, commit}`. `commit` 은 PR 리뷰의 `commit_id`, 댓글이면 `null` |
| 1 | `dispatches[].accounts` | 이어 띄우기로 계정이 바뀐 시각 목록 `[{at, account}]`. 바뀌지 않았으면 빈 목록 |
| 2 | `events` | `{ready_at, questions: [{at, answered_at}], ci: [{at, conclusion}]}`. 읽지 못한 묶음은 `null` |
| 2 | `minutes_waiting_user_to_end` | 첫 띄우기부터 머지나 닫힘까지 질문이 답을 기다린 시간. 겹친 구간은 한 번만 센다 |
| 3 | `dispatches[].reason`, `dispatches[].recommended` | 지시서의 `worker.reason`, 띄울 때 한도가 남은 1등 후보 `{agent, model, effort}` 또는 `null` |

머지까지 걸린 시간(DECISION37)은 기록에 따로 두지 않고 읽을 때 계산한다. 끝난 시각에서 첫 dispatch 의 `at` 을 빼고 `minutes_waiting_user_to_end` 를 뺀다. 이 칸이 없는 옛 기록은 `minutes_waiting_user` 를 빼고, 그것도 없으면 빼지 않는다. 새 기록에서 이 칸이 `null` 이면(답이 없는 질문) 그 PR 의 시간은 "기록 없음" 이고 시간 중앙값에서 빠진다.

### 새 상태 파일

[저장 모델의 orch 루트 파일 표](../../data-schema.md#orch-루트에-더하는-파일)에 더한다. 모두 지우지 않는다(DECISION18).

| 파일 | PR | 한 항목 |
| --- | --- | --- |
| `state/limit-cycles.json` | 1 | 열쇠 `<제공자>\t<계정 id>\t<한도 id>\t<초기화 시각을 시 단위로 반올림한 값>` 에서 `{max_used, first_at, last_at, resets_at}` 로. 옆 잠금 안에서 읽고 rename 으로 쓴다 |
| `state/codex-token-factor.json` | 1 | `{factor, measured_at}`. 옛 Codex 기록을 나눌 홈 중복 수. 한 번 쓰고 바꾸지 않는다 |
| `state/account-switches.jsonl` | 1 | `{at, dispatch, account}`. 이어 띄우기로 계정이 바뀐 때 |
| `state/local-checks.jsonl` | 2 | `{at, worktree, branch, ran_sec, waited_sec, code}`. `heavy-slot` 의 실행 한 번. 바깥 대기열 안에서 다시 부른 실행(`HEAVY_SLOT_HELD`)은 쓰지 않아 두 번 세지 않는다 |
| `state/limit-stops.jsonl` | 2 | `{at, dispatch, provider}`. 한도로 멈춘 dispatch 하나 |

- 한도 주기는 저장소마다 따로 쌓인다. 같은 계정을 여러 저장소의 루프가 읽기 때문이다. 화면과 계산은 등록 저장소의 기록을 열쇠마다 합치고 `max_used` 는 큰 값을 쓴다.
- 주기마다 늘어난 % 는 그 주기의 `max_used` 다. 주기는 초기화 시각 직후 0 에서 시작하기 때문이다. 주기 끝 가까이 읽은 값이 없으면 작게 나온다. 30분 주기 판독으로 그 차이를 줄인다.
- 초기화 시각은 서버가 계산해 읽을 때마다 밀리초가 조금씩 다르다(2026-12-11 Claude 캐시 `2026-12-17T07:59:59.986Z`). 시 단위로 반올림한 값을 열쇠에 써 한 주기가 여러 열쇠로 나뉘지 않게 한다.
- 비율 계산에 쓰는 창은 Claude 의 `주간`, Codex 기본 한도(`limit_id` 가 `codex`)의 주간 창, Grok 이 준 주기(`주간` 또는 `월간`)다. 모델별 창(Claude `Opus 주간`, Codex 모델별 한도)은 기록만 하고 비율에 쓰지 않는다.

### 한도 비율 계산

- dispatch 의 기간이 한도 초기화 시각을 걸치면 그 시각에서 기간을 나눠 조각마다 판독기로 따로 읽고, 조각의 비용을 그 조각이 든 주기에 넣는다. 실측 기록을 쓸 때 `limit-cycles.json` 의 초기화 시각으로 나눠 `dispatches[].segments`(`[{from, until, tokens}]`)에 남긴다. 세션 파일이 나중에 지워져도 나눈 값이 남는다. 진행 중인 작업은 화면이 같은 방법으로 바로 읽는다. Grok 은 턴 단위라 `endedAt` 이 든 조각에 그 턴을 넣는다.
- `segments` 가 없는 옛 기록은 dispatch 가 끝난 시각(다음 dispatch 의 시작이나 PR 끝)이 든 주기에 그 dispatch 비용 전체를 넣는다. dispatch 토큰이 없는 옛 기록은 PR 을 연 dispatch 에 PR 비용 전체를 넣는다(DECISION36 과 같은 대체). 이어 띄우기로 계정이 바뀐 dispatch 는 바뀐 시각에서 기간을 나눠 앞뒤 토큰을 각 계정에 넣는다.
- 주기 안 모든 등록 저장소 작업의 비용 합으로 주기 증가 % 를 나눠 각 작업 몫을 정한다. 진행 중인 작업도 지금까지 읽은 토큰으로 포함하므로 값은 주기가 끝날 때까지 바뀐다.
- 계정 id 가 없는 옛 dispatch 는 그 주기에 기록된 계정이 하나일 때만 그 계정으로 본다. 둘 이상이거나 주기 기록이 없으면 "한도 모름" 이다.
- 주기는 같은 제공자, 계정, 한도의 앞 주기 초기화 뒤부터 이 주기 초기화까지다. 앞 주기 기록이 없으면 주기 길이(주간 7일, 월간 31일)만큼 거슬러 센다. 월간 결제 기간이 28~31일로 달라도 첫날이 빠지거나 앞 주기와 겹치지 않게 하려는 것이다. 토큰을 쓰지 않은 조각은 주기를 찾지 못해도 "한도 모름" 으로 만들지 않는다.
- 후보의 "PR 하나의 한도 비율"(REQ16)은 머지된 PR 마다 그 후보가 맡은 dispatch 의 비율을 더해 평균을 낸다. 그 후보의 비율을 모르는 PR 은 평균에서 뺀다. CLI 와 화면의 추천은 완료 기록만 주기 합에 넣는다. 작업 목록에는 진행 중인 토큰도 반영한다.

### 화면 API

서버는 아래 경로에서 GET 과 HEAD 를 받는다. 질의 인자 `repo`(주 checkout 경로 또는 `all`)와 `period`(`this-week`, `last-week`, `4-weeks`, `all`)를 공통으로 받는다.

| 경로 | 내용 |
| --- | --- |
| `/` | `page.html`. `tab`, `repo`, `period`, `row` 는 화면의 현재 선택이다 |
| `/api/repos` | 등록 저장소와 기록 유무 |
| `/api/overview` | 개요 카드. 앞 기간 값과 한도 카드는 계정마다 최신 주기 값 |
| `/api/candidates?row=<행>` | 추천 탭. PR 2 는 후보 값만, PR 3 뒤에는 판정과 순위까지 |
| `/api/tasks` | 작업 목록과 저장소 합계, 코디네이터 행 |
| `/api/tasks/log?repo=<경로>&key=<PR 번호 또는 dispatch>` | 처리 로그 한 작업 |
| `/api/diagnosis` | 진단 패턴과 코디네이터 몫 |

- 모든 빈 값은 `{value: null, reason: "토큰 기록 없음" | "단가 없음" | "한도 모름" | "기록 없음"}` 꼴로 보낸다. 화면은 숫자 대신 이유를 그대로 그린다.
- 기간은 로컬 시간 월요일 0시 기준이다(DECISION27). 끝난 작업은 머지나 닫힌 시각으로 넣고, 진행 중인 작업은 늘 넣는다(DECISION33).
- 탭이나 선택값이 바뀌면 방문 기록에 추가하고, 뒤로 가기와 앞으로 가기는 주소에 있는 선택값을 적용한다. 처리 로그를 펼치는 동작은 방문 기록에 추가하지 않는다.
- API 의 `X-Orch-Read-At` 헤더는 서버가 스냅샷 읽기를 마친 시각이다. 화면의 읽은 시각은 이 값을 보여 준다.
- PR 이 끝날 때 GitHub 에서 읽은 제목을 실측 기록의 `pr_title` 에 남긴다. 제목이 없는 옛 PR 은 번호로, 진행 중인 작업은 브랜치로 열린 PR 을 찾는다. 작업 목록에 나온 항목만 저장소별로 묶어 조회한다.

![PR 제목과 브랜치가 보이는 대시보드 작업 목록](dashboard-speed-titles.png)

가짜 기록으로 찍은 화면이에요. 2026-12-13

### 후보 값과 점수

- 후보는 `effective` 의 에이전트, 정식 모델 ID, effort 가 모두 같을 때 한 후보로 묶는다. 모델 표의 effort `기본` 과 기록의 `null` 은 같은 값이다. 행은 PR 을 연 dispatch 의 `task_row` 다. 후보 목록은 [모델 표](../../../skills/orch/references/agent-selection.md#모델)의 그 행 후보(`modelPolicies`)와 그 행 기록에 나온 표 밖 후보를 합친다(DECISION23, DECISION29).
- 후보 값 계산은 크기 구간별 비용과 시간(REQ11), 저장소별 값(DECISION35)을 참고 칸으로 함께 낸다. 순위에는 쓰지 않는다.
- 일부 dispatch 만 토큰이 없는 PR 은 PR 하나를 통째로 비용 분자와 분모에서 뺀다(DECISION22). 읽힌 dispatch 만 붙이면 그 PR 의 실패 비용 일부가 빠져 유리해진다. 단가를 아는 조각으로 비용을 내고, 단가를 모르는 조각은 빠진 건수로 표시한다. 단가를 아는 조각이 없을 때는 "단가 없음" 으로 보인다.
- 값은 최근 4주(머지나 닫힌 시각) 모든 등록 저장소 기록으로 계산한다(DECISION13, DECISION31, DECISION35). 비용은 dispatch 비용을 그 dispatch 후보에, 머지 수는 PR 을 연 후보에 붙인다(DECISION22, DECISION36).
- 심각 지적은 `first_review` 의 척도로 정한다. 칸에 `P5` 가 있으면 표 리뷰라 `P1`, `P2` 를, `P0` 이 있으면 배지라 `P0`, `P1` 을 센다(DECISION30).
- 점수와 판정 순서: 측정 부족, 품질 하한 미달, 단가 없음과 비용 모름, 머지 없음 순서로 먼저 맞는 판정 하나를 붙이고 순위에서 뺀다. 남은 후보로 DECISION21 의 점수를 내고 줄 세운다. 한도 소진은 순위를 두고 표시만 한다. 소진 판정은 띄우기와 같은 `launchLimits` 와 `exhaustedWindows` 를 쓴다(DECISION28). CLI 의 기계용 값 `limit=exhausted` 는 화면의 "한도 소진" 에 해당한다.

## 실패와 일관성

- 기록 쓰기는 지금처럼 실패해도 마무리와 정리를 막지 않는다. 새 칸 하나를 못 읽으면 그 칸만 `null` 이다. `limit-cycles.json`, `local-checks.jsonl`, `limit-stops.jsonl` 쓰기 실패는 `LIMIT-CYCLES-FAIL` 같은 한 줄만 남기고 원래 동작(띄우기, 검사 실행, 한도 알림)을 계속한다.
- 옛 기록 호환: 읽는 쪽은 모든 새 칸을 없을 수 있는 값으로 다룬다. `reportable` 검사에 새 칸을 넣지 않는다. 그래서 옛 기록도 집계와 화면에 그대로 나온다.
- 다른 저장소 기록의 손상 줄은 지금 집계처럼 건너뛰고 경고만 남긴다. 화면은 그 저장소에 "손상 줄 N개" 를 붙인다.
- 한도 주기 파일은 여러 프로세스(루프, 띄우기)가 쓴다. [파일 잠금](../../../modules/file-lock.ts)으로 읽고 고쳐 rename 한다. 같은 열쇠는 큰 값만 남기므로 쓰는 순서가 결과를 바꾸지 않는다.
- 서버: 포트가 쓰이면 `EADDRINUSE` 에서 다른 포트를 시도하지 않고 `DASHBOARD-PORT-BUSY <포트>` 와 `--port` 안내를 내고 종료 코드 1 로 끝난다. Ctrl+C(SIGINT)에서 서버를 닫고 0 으로 끝난다.
- 서버는 `Host` 머리가 `127.0.0.1:<포트>` 나 `localhost:<포트>` 가 아니면 403 을 낸다. 다른 사이트가 이 맥 브라우저로 이름을 바꿔 붙여 기록을 읽는 것을 막는다. GET 과 HEAD 밖의 메서드는 405 다.
- 화면 요청 하나가 Orca 명령(저장소 목록, 메일함)이나 Grok 한도 명령을 부를 때는 시간 제한을 두고, 실패하면 그 값만 "기록 없음" 이나 "한도 모름" 으로 보낸다. 한도 판독은 서버 안에서 5분 기억한다.
- 서버는 저장소 기록 스냅샷과 저장소별 코디네이터 토큰 판독 결과를 30초 동안 함께 쓴다. 토큰 판독은 파일 크기와 수정 시각이 그대로면 이전 값을 재사용한다.
- 조회한 옛 PR 제목은 서버가 켜져 있는 동안 기억한다. 실패한 옛 PR 조회는 5분, 열린 PR 조회는 30초 뒤 다시 할 수 있다. 제목을 읽지 못해도 작업 목록은 지시서 제목이나 브랜치 이름으로 보인다. 작업 목록 요청은 제목 조회 완료를 최대 2초 기다린다. 그 뒤에 조회한 제목은 다음 요청에서 쓴다.
- 지시서 검사의 1등 계산은 경고만 내므로 실패를 드러내지 않는다. 저장소 목록, 기록 읽기, 한도 판독 가운데 하나라도 실패하거나 시간 제한(전체 5초)을 넘으면 경고를 내지 않는다. 원격 띄우기도 내지 않는다. launch-worker 는 이미 읽은 한도 결과를 `spec-lint` 에 넘겨 두 번 읽지 않는다. 테스트는 저장소 목록과 한도 판독을 인자로 바꿔 끼운다.
- 세션 파일의 마지막 줄이 쓰는 중이라 JSON 이 아니면 건너뛰고, 다음 읽기에서 그 위치부터 다시 읽는다. 첫 화면 요청에서 코디네이터 세션을 처음 훑을 때는 요청 하나에 10초를 넘기지 않고, 다 못 읽은 저장소는 "읽는 중" 으로 보내 새로고침 때 이어 읽는다.
- Orca 저장소 목록의 경로가 이 맥에 없으면 그 저장소는 "기록 없음" 이다. 각 저장소의 orch 루트는 그 저장소의 기본 위치(`<주 checkout>/.orch`)다. 대시보드를 띄운 셸의 `ORCH_DIR` 은 그 셸의 저장소에만 쓴다.
- 배포 순서는 PR 순서와 같다. PR 2 는 PR 1 의 dispatch 토큰과 단가표, PR 3 은 PR 2 의 후보 값 계산을 쓴다. 앞 PR 이 머지되기 전에 뒤 PR 을 시작하지 않는다.

## 검증 전략

| 대상 | 어디서 확인하나 |
| --- | --- |
| REQ1 | 판독기 단위 테스트(만든 세션 파일, 링크로 겹친 홈 둘, 하위 에이전트 파일)와, 옮기기 전후 판독을 이 맥의 기존 기록 전체에 돌리는 일회성 비교. Claude 세션 본문은 PR 마다 같은 값, Codex 세션 판독 기록은 옛 값을 보정 값으로 나눈 값과 같은지 본다. Orca 사용량에서 읽은 옛 Codex 기록이 보정되지 않는 경우와, 제공자가 섞인 옛 PR 이 "토큰 기록 없음" 이 되는 경우도 테스트한다. 섞인 옛 PR 수는 PR 본문에 적는다. 비교 결과와 다시 잰 스펙 근거 수치(DECISION19, DECISION38)는 PR 본문에 적고 스펙을 고친다 |
| REQ2 | 만든 Grok `usage.json` 으로 항목별 값과 빠진 항목의 `null` 을 본다. 실제 Grok PR 하나의 기록을 머지 뒤 확인한다 |
| REQ3 | 만든 리뷰 응답에서 같은 커밋의 두 리뷰가 둘로 세지는지 본다 |
| REQ4 | 단가표 판독 테스트, 표에 없는 모델이 "단가 없음" 인지, 집계 명령 출력의 비용 칸 |
| REQ5 | `limit-share` 단위 테스트(주기 둘, 계정 둘, 계정 모르는 옛 dispatch, 초기화 전후에 사용량이 있는 dispatch), `orch routing tasks` 의 출력 |
| REQ6, REQ7 | 서버 테스트가 임의 포트로 띄워 GET 응답, POST 405, 잘못된 Host 403, 포트 충돌 종료를 본다. 테스트 동안 `gh` 를 부르면 실패하는 가짜 실행 파일을 PATH 앞에 둔다 |
| REQ8~REQ15, REQ21 | `dashboard-data` 를 만든 기록 폴더 둘과 세션 파일로 돌려 API JSON 을 본다. verify 단계는 실제 기록으로 화면을 띄워 브라우저 스크린샷으로 네 탭을 확인한다 |
| REQ16~REQ19 | `routing-score` 단위 테스트(판정마다 한 경우, 1등 점수 1), 추천 명령 출력, `spec-lint` 테스트에서 1등이 아닐 때만 경고가 나고 종료 코드가 0 인지 |
| REQ20 | 띄우기 이력에서 실측 기록으로 `reason` 과 `recommended` 가 옮겨지는지 |

## 다른 기능의 규칙 변경

| 기능 | 고칠 파일 | PR |
| --- | --- | --- |
| orch-routing 실측 기록 | [orch-routing 스펙](../orch-routing/spec.md)의 기록 항목 표에 새 칸을 더한다. REQ7 집계의 비용이 단가표를 읽는다는 줄을 고친다 | 1, 2, 3 |
| orch-routing 본문 저장 금지 | [orch-routing 스펙](../orch-routing/spec.md#기록-항목)의 "지시서 본문은 남기지 않는다" 아래에, 지시서의 `worker.reason` 한 칸은 예외로 남긴다는 줄을 더한다(스펙 DECISION24). 줄 형식의 옛 지시서는 이유 값을 읽지 않고 `null` 로 둔다 | 3 |
| 모델 선택 안내 | [agent-selection.md](../../../skills/orch/references/agent-selection.md)의 실측 기록 절에 단가표, `orch routing tasks`, 화면, 추천 명령을 적는다 | 1, 2, 3 |
| 저장 모델 | [data-schema.md](../../data-schema.md)의 orch 루트 파일 표에 새 상태 파일을 더한다 | 1, 2 |
| 가격 근거 | [orch-routing 근거](../orch-routing/evidence.md)의 비교 근거 위에 현재 단가는 단가표가 소유한다는 줄을 단다. 당시 값은 보존한다 | 1 |
| 무거운 검사 대기열 | [heavy-checks.md](../../../skills/orch/references/heavy-checks.md)에 실행 기록이 남는다는 줄을 더한다 | 2 |

## 결정

| 결정 | 종류 | ADR 또는 필요 없음의 이유 | 현재 규칙의 원본 |
| --- | --- | --- | --- |
| 로컬 화면 서버의 접속 제한 | architecture | 필요 없음. 이 기능 하나가 쓰고, 되돌릴 때 서버 파일만 지우면 된다 | `dashboard/orch-dashboard.ts` 머리 주석 |

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 새 기록 칸을 어느 PR 이 더하나 | 그 칸을 처음 쓰는 요구사항의 PR. 처리 로그 시각과 로컬 테스트 시간은 PR 2, 이유와 1등은 PR 3 | 작성자 | 스펙이 PR 마다 요구사항을 정했다. 한 PR 에 모으면 PR 1 이 화면 없이 쓰이지 않는 칸까지 갖는다. 대가로 처리 로그는 PR 2 머지 뒤의 PR 부터 다 채워진다 |
| DECISION2 | 등록 저장소의 원본 | `orca repo list` 의 경로. orch 루트에 기록이 없으면 "기록 없음" | 작성자 | `orch feedback collect` 가 같은 목록을 쓴다. 새 등록 장부를 만들지 않는다 |
| DECISION3 | 코디네이터 세션을 고르는 법 | 주 checkout 경로의 세션 가운데 `orca orchestration` 도구 호출이 있는 세션. 하위 에이전트 파일 포함 | 작성자 | Orca 터미널 목록에 세션 id 가 없어 터미널에서 세션을 바로 찾지 못한다(2026-12-11 `orca terminal list` 실측). worker 도 `orca orchestration` 을 부르지만 워크트리에서 돌아 이 경로에 남지 않는다. 워크트리에서 연 코디네이터 세션은 worker 와 구분할 수 없어 빠진다. 2026-12-11 이 맥의 메인 코디네이터 터미널은 주 checkout 에서 돌았다 |
| DECISION4 | 코디네이터 세션 중복 제거 | 파일은 실제 경로로 한 번 읽고 턴은 제공자의 턴 id 로 한 번만 센다 | 작성자 | 프로필 다섯 개의 `projects` 가 같은 폴더의 링크다(2026-12-11 실측). 지금 worker 판독도 `message.id` 로 같은 일을 한다 |
| DECISION5 | 판독을 바꾼 기록의 구분 | 새 기록에 `tokens_reader: 2` 를 남기고, 없는 기록만 옛 판독으로 본다 | 작성자 | 스펙 DECISION39 와 DECISION40 으로 판독이 바뀐다. 기록 파일을 고치지 않고 읽을 때 보정하려면 어느 기록이 옛 판독인지 알아야 한다. 기록 시각으로 나누면 PR 1 이 배포된 맥마다 날짜가 달라 틀린다 |
| DECISION6 | 한도 증가를 얻는 법 | 판독 값을 주기마다 최댓값으로 쌓는다. 띄울 때와 상주 루프 30분마다 읽는다 | 작성자 | 지금 한도 값을 지난 시점으로 남기는 곳이 없다. 주기 하나에 한 항목이라 파일이 작다. 루프가 없는 저장소는 띄울 때만 쌓여 값이 작게 나올 수 있다 |
| DECISION7 | 한도 주기 기록을 두는 곳 | 저장소마다 orch 루트의 `state/` | 작성자 | 머신 폴더는 잃어도 되는 값만 두는 곳이라 지우지 않는 기록(DECISION18)과 맞지 않는다 |
| DECISION8 | 계정이 여럿일 때 한도 | 계정마다 따로 쌓고 비율도 그 계정 안에서 나눈다. 개요 카드는 제공자 아래 계정마다 한 줄 | 작성자 | 사용자가 한도가 차면 다른 계정으로 바꿔 일한다([limit-resume](../limit-resume/spec.md)). 계정을 합치면 한 계정의 % 가 다른 계정 작업에 나뉜다 |
| DECISION9 | 단가표 형식과 자리 | `skills/orch/references/model-prices.md` 의 Markdown 표 | 작성자 | 모델 표와 한도 표가 같은 꼴로 읽힌다(`limit-table.ts`). PR 에서 사람이 고치고 읽기 쉽다 |
| DECISION10 | 주지 않는 토큰 항목의 비용 | 더하지 않는다. 토큰이 있는데 단가가 없을 때만 "단가 없음" | 작성자 | 받지 않은 항목은 청구되지 않는다. REQ2 가 빈 항목을 0 으로 쓰지 말라고 해 기록에는 `null` 로 둔다 |
| DECISION11 | 화면 기술 | `node:http` 와 HTML 파일 하나, 외부 라이브러리와 외부 주소 없음 | 작성자 | 의존을 늘리지 않고, 기록이 이 맥 밖으로 나가지 않는다(DECISION9) |
| DECISION12 | 명령 이름 | `orch dashboard`, `orch routing tasks`, `orch routing recommend` | 작성자 | 화면은 실측 밖(코디네이터 세션)도 보여 `routing` 아래 두지 않는다. 나머지는 기존 `orch routing report` 옆에 둔다 |
| DECISION13 | 로컬 테스트 시간의 원본 | `heavy-slot` 의 실행 시간(기다린 시간 제외) | 작성자 | 긴 검사는 대기열을 거친다(heavy-checks.md). 대기열 밖의 짧은 실행은 30분 기준에 영향이 작다 |
| DECISION14 | 옛 기록의 머지까지 걸린 시간 | `minutes_waiting_user`(준비까지 대기)를 빼고, 없으면 빼지 않는다 | 작성자 | 옛 기록에는 준비 뒤 대기가 없다. 비워 두면 4주 표본 대부분이 사라진다. 4주가 지나면 새 칸 기록으로 바뀐다 |
| DECISION15 | 띄울 때 1등을 남기나 | 남긴다(`recommended`) | 작성자 | 나중 기록으로 다시 계산한 순위는 그때 코디네이터가 본 순위와 다르다. 이유를 읽을 때 무엇과 비교했는지가 필요하다 |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 측정 보강 | REQ1, REQ2, REQ3, REQ4, REQ5 | - |
| 2 | 로컬 대시보드 | REQ6, REQ7, REQ8, REQ9, REQ10, REQ11, REQ12, REQ13, REQ14, REQ15, REQ21 | 1 |
| 3 | 추천 점수와 지시서 검사 연동 | REQ16, REQ17, REQ18, REQ19, REQ20 | 2 |
