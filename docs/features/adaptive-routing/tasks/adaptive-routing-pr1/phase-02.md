# Phase 02. 하루 재계산이 카탈로그와 스냅샷을 저장한다

**Execution profile**: standard

## 목표

루프가 모델 감지 다음에 하루 한 번 허용 후보를 만들고, 기존 순위 함수에 그 후보만 넘겨 비율과 기본 후보를 머신 폴더의 `routing-policy.json` 에 저장한다.

**범위 외**: `launch-worker.ts`, `spec-lint.ts`, `dashboard-data.ts` 의 `recommendation` 이 표 후보와 `routing.challengers` 를 넘기는 경로, 추천 탭, `orch routing recommend` 의 응답. 새 사용자 명령과 새 설정 키는 만들지 않는다. `routing.challengers` 경고와 `allocation` 의 `weighted` 기록은 PR 3 이다.

## 컨텍스트

루프 부모는 `skills/orch/scripts/loop/lifecycle.ts` 에서 `watchModels` 를 부른 직후, `if (!once)` 블록 안에서 재계산을 호출한다. 실패는 `MODEL-WATCH-FAIL` 처럼 루프 로그에만 남기고 틱을 막지 않는다.

머신 폴더 루트는 `skills/orch/scripts/lib/machine/machine.ts` 의 `machineDir()` 이다. 쓰기는 `modules/file-lock.ts` 의 `withFileLock` 으로 `routing-policy.json.lock` 을 잡고, `skills/orch/scripts/loop/model-watch.ts` 의 `writeWatch` 처럼 임시 파일에 쓴 뒤 `renameSync` 한다.

Codex 목록과 세대 선택은 `skills/orch/scripts/lib/accounts/model-generation.ts` 의 `readCodexModels`, `isCurrent`, `chooseGeneration`, `parseModel` 이다. 모델 표는 `skills/orch/scripts/lib/spec/selection.ts` 의 `modelPolicies` 와 `skills/orch/scripts/lib/accounts/limit-table.ts` 의 `readSelectionTable` 이다. 표의 Claude `claude-sonnet-5-5` 는 `skills/orch/scripts/core/model-names.ts` 의 `FAMILY_IDS.sonnet` 과 같다.

순위 입력은 `skills/orch/scripts/lib/usage/dashboard-data.ts` 의 `recommendationSnapshot` 이 모으는 기록, 배정, factor 다. 집계는 `skills/orch/scripts/core/routing-candidates.ts` 의 `collectRoutingCohorts` 와 `skills/orch/scripts/core/routing-score.ts` 의 `rankRoutingCohorts` 다. 하루 호출만 허용 후보를 넘긴다. `recommendation` 함수의 기존 인자는 그대로 둔다.

시작 기록은 등록 저장소의 `launch-history.jsonl` 이다. 읽는 함수는 `skills/orch/scripts/lib/launch/launch-history.ts` 의 `launchHistory` 다. 세션이 실제로 시작한 행은 `effective` 가 있고 `model_unverified` 가 아니며 `effective.modelId ?? effective.model` 이 비어 있지 않은 행이다. 조합은 `effective.agent`, `effective.modelId ?? effective.model`, `effective.effort` 만 쓴다. 기록 맨 위의 `agent`, `model`, `effort` 는 쓰지 않는다. 등록 저장소 목록은 `dashboard-data.ts` 의 `listRepos` 다. 단가는 `skills/orch/scripts/lib/usage/model-prices.ts` 의 `readModelPrices()` 다. 스냅샷 `account_id` 는 `skills/orch/scripts/lib/accounts/worker-account.ts` 의 `selectedCodexAccount().id` 다. 시스템 기본은 null 이다. 시작 기록의 선택 계정은 `skills/orch/scripts/lib/accounts/launch-limits.ts` 의 `launchLimits(false, now).account(agent)` 다.

**요구사항**: REQ1, REQ2, REQ3

**근거 문서**: `docs/features/adaptive-routing/spec.md`, `docs/features/adaptive-routing/design.md`, `docs/adr/050-adaptive-routing-snapshot.md`, `docs/data-schema.md`

## 의도 메모

- Claude 관측의 모델 문자열을 정식 id 로 바꾼 뒤 `tokenCost` 에 넘기지 않는다. `collectRoutingCohorts` 에 선택 인자 `bind` 를 더하고, 기본값은 인자를 그대로 돌려준다. 비용은 지금처럼 `workerOf(dispatch).model` 로 계산한 뒤에만 `bind` 로 소속 키를 만든다. 하루 호출의 `bind` 는 Claude 만 `parseModel` 의 계열을 `FAMILY_IDS` 로 바꾼다. Codex 와 Grok 은 그대로 둔다. Grok 꼬리는 기존 `canonicalModel` 이 `entryFor` 안에서 뗀다.
- `sameWorker` 는 쓰지 않는다. Codex 는 기존 `sameCandidate` 가 slug 일치를 본다.
- 스냅샷에 띄우기가 다시 적용할 작업 제약 비율은 넣지 않는다.
- 설계의 "다른 기능의 규칙 변경" 표에서 데이터 스키마의 `allocation` 과 `routing.challengers` 문장 변경은 PR 3 이다. 이 PR 은 새 머신 파일 행만 더한다. 그 파일의 칸은 이 PR 이 정한다.

## 작업 항목

### 1. 소속 키만 바꾸는 `bind`

`collectRoutingCohorts` 와 `collectCandidateObservations` 의 마지막에 선택 인자를 더한다.

```ts
bind?: (worker: Worker) => Worker
```

기본은 `(worker) => worker` 다. `eligible` 을 넣을 때와 관측 dispatch 를 `entryFor` 에 넣을 때만 `bind` 를 적용한다. `costsOf` 와 `tokenCost` 에는 적용하지 않는다. `recommendation` 은 이 인자를 넘기지 않는다.

`routing-policy.ts` 가 내보내는 `claudeMembership` 은 에이전트가 `claude` 이고 `parseModel` 계열이 `FAMILY_IDS` 에 있을 때만 `model` 을 그 정식 id 로 바꾼 `Worker` 를 돌려준다. 그 외는 입력 그대로다.

테스트는 `routing-policy.spec.ts` 에 둔다. 최소 기록으로 `collectCandidateObservations` 를 두 번 부른다.

- 허용 후보는 `claude`, `claude-opus-5-5`, `high` 하나다. 관측 dispatch 의 model 은 `claude-opus-5-6` 이고 토큰이 있다. 단가표에는 `claude-opus-5-6` 만 양의 입력 단가가 있다. `bind` 가 `claudeMembership` 이면 반환 후보의 model 은 `claude-opus-5-5` 이고 비용 값이 숫자다.
- 같은 입력에 `bind` 가 없으면 `claude-opus-5-5` 후보의 관측 수는 0 이다.
- Codex 관측 slug `gpt-6.2-sol` 은 허용 후보 `gpt-6.3-sol` 에 붙지 않고, 같은 slug 일 때만 붙는다.

기록에 필요한 칸은 `collectCandidateObservations` 가 읽는 `repo`, `pr`, `outcome`, `dispatches`( `agent`, `model`, `effort`, `opened_pr`, `tokens`) 다. 크기 비중은 이 사례에서 만들지 않아도 된다. `collectCandidateObservations` 를 직접 부른다.

### 2. 카탈로그

`routing-policy.ts` 에 순수 함수 `buildCatalog` 를 둔다. 입력은 모델 표 문자열, Codex 모델 목록 또는 실패, 시작 기록 또는 실패, 이전 스냅샷의 카탈로그다.

Codex 목록이 실패면 함수는 `{ status: 'keep-snapshot' }` 를 돌려준다. 호출자는 파일을 쓰지 않는다.

목록이 있으면 Codex 후보는 아래만 넣는다.

- `isCurrent` 이고 `parseModel` 이 Codex 계열을 내는 모델은, 계열과 effort 마다 그 effort 를 지원하는 가장 새로운 현재 세대 slug 하나와 그 effort 다. 더 새 현재 세대가 그 effort 를 지원하면 옛 slug 는 넣지 않는다. 더 새 현재 세대가 그 effort 를 지원하지 않으면 그 effort 를 지원하는 가장 새로운 현재 slug 만 남긴다.
- `isCurrent` 인데 `parseModel` 이 null 이면 그 slug 와 `efforts` 배열의 effort 각각을 후보로 둔다. effort 가 없으면 후보로 두지 않는다.
- `visibility` 가 `list` 가 아니거나 설명이 Legacy 또는 Previous generation 으로 시작하면 넣지 않는다.

Claude 시드는 `modelPolicies` 의 모든 행에서 에이전트가 `claude` 인 칸이다. model 을 `parseModel` 로 읽어 `FAMILY_IDS` 의 정식 id 로 바꾼다. effort 가 `기본` 이면 null 이다. `CLAUDE_FAMILIES` 에 없는 계열은 넣지 않는다.

시작 기록을 읽지 못하면 이전 카탈로그의 Claude 후보를 유지하고, Grok 은 시드 `grok` `grok-4.7` `high` 에 이전 Grok 후보를 합친다. 저장소 하나의 `launchHistory` 가 예외를 던지면 그 실패다. `ENOENT` 는 그 함수가 빈 배열을 돌려주므로 실패가 아니다. 이 실패는 파일을 통째로 남기는 경우가 아니다. Codex 목록을 읽었으면 그 후보는 갱신하고 파일을 쓴다. 파일을 쓰지 않는 경우는 Codex 목록 실패, 단가나 모델 표나 순위 스냅샷을 읽지 못한 경우뿐이다. 설계의 실패 열이 Claude 와 Grok 만 이전 후보를 유지하게 한다.

시작 기록이 있으면 Claude 는 시드에 더해, `effective.agent` 가 `claude` 이고 세션 모델의 계열이 `FAMILY_IDS` 에 있는 행의 정식 id 와 `canonicalEffort` 를 더한다. Grok 은 시드에 더해, `effective.agent` 가 `grok` 인 행의 `canonicalModel` 과 `canonicalEffort` 를 더한다.

선택 계정은 그 행의 `effective.agent` 로 `launchLimits(false, now).account(agent)` 를 부른 값이다.

- 반환이 `null` 이면 그 제공자의 계정을 확인하지 못한 것이다. Claude 는 시작 기록 실패와 같이 이전 Claude 후보만 유지하고, 그 제공자의 시작 행은 더하지 않는다. Grok 은 원격이 아니면 `system-default` 를 돌려주므로 이 가지에 들어오지 않는다.
- 반환이 `system-default` 이면 `account` 칸이 없거나 null 이거나 `system-default` 인 행만 남긴다.
- 그 밖의 문자열이면 `account` 가 그 문자열과 같은 행만 남긴다. 계정 칸이 없는 옛 행은 뺀다.

카탈로그에 거절 목록 칸은 없다.

### 3. 행 결과와 파일

`refreshRoutingPolicy` 를 내보내 루프가 부른다. 테스트는 파일 경로, 시각, Codex 목록 읽기, 시작 기록, 단가, 모델 표, 순위 스냅샷, 선택 계정, `rank` 를 인자로 넣는다. 인자가 없으면 `readCodexModels`, `launchHistory`, `readModelPrices`, `readSelectionTable`, `recommendationSnapshot`, `selectedCodexAccount().id`, `launchLimits(false, now).account`, `rankRoutingCohorts`, `machineDir()` 아래 `routing-policy.json` 을 쓴다. 테스트는 이 읽기를 함수로 바꿔 프로세스를 띄우지 않는다.

`rank` 의 기본은 `(rowId, input) => rankRoutingCohorts(input)` 다. `rowId` 는 모델 표의 행 id 다. 테스트는 지정한 행 id 에서만 예외를 던지게 이 인자를 바꾼다. `rankRoutingCohorts` 자체는 행 하나만 던지지 않는다.

24시간 상수는 `model-watch.ts` 의 `WATCH_MS` 와 같은 값이다. `routing-policy.json` 에 `withFileLock` 을 잡은 뒤 파일을 다시 읽는다. `recalculated_at` 부터 `WATCH_MS` 가 지나기 전에는 계정 id 가 달라도 반환만 한다. 그 반환은 단가, Codex 목록, 시작 기록, 순위 스냅샷을 읽지 않는다. 잠금은 동기라, 같은 프로세스의 두 번째 호출은 첫 쓰기가 끝난 뒤 잠금 안에서 새 `recalculated_at` 을 본다. 테스트는 그 네 읽기가 없는지와, 창 안에서 두 번 부르면 파일 쓰기가 한 번인지를 본다.

보안 리뷰 행의 허용 후보는 표의 에이전트 `claude`, 모델 `claude-sonnet-5-5`, effort `high` 를 정식 id 로 바꾼 하나다. 다른 행의 허용 후보는 카탈로그 전체다.

각 행은 `collectRoutingCohorts` 에 그 허용 후보와 `claudeMembership` 을 넘기고 주입한 `rank` 로 순위를 매긴다. Codex 목록이 실패하거나, 단가나 모델 표나 순위 스냅샷을 읽다 예외가 나면 파일을 쓰지 않고 로그 `ROUTING-POLICY-FAIL` 한 줄을 남긴다. 한 행의 `rank` 만 예외를 던지면 그 행은 이전 결과의 후보, 비율, 기본 후보, 이력, `policy_version`, `calculated_at` 을 유지하고 `held_reason` 만 예외 메시지로 바꾼다. 이전 행이 없으면 비율은 만들지 않고 `held_reason` 만 둔다. 다른 행은 갱신한다.

비율의 `rank` 는 허용 후보와 같은 키의 순위 결과에서 가져온다. 허용 집합에 없는 과거 관측은 순위 결과에 남아 있으면 `ratio` null 로 저장하고 추첨 비율의 N 에는 넣지 않는다. 0.90 의 수신자는 이력이 비어 있으면 표의 첫 후보를 바꾼 값이고, 이력이 있으면 저장된 현재 기본 후보다. Codex 의 바꾼 slug 는 `chooseGeneration` 의 반환을 쓴다. 반환이 있으면 `generation.to` 이고, null 이면 표의 slug 다. null 은 이미 현재 세대인 경우와 파싱 실패에 모두 난다. `kept` 의 `generation.to` 는 옛 slug 와 같고, `fallback` 의 `to` 는 현재 세대가 아닐 수 있다. Claude 는 정식 id, Grok 은 `canonicalModel` 이다. 그 값이 허용 집합에 있을 때만 `assignRatios` 에 넘긴다.

기본 후보의 시작 값은 그 수신자와 같다. 품질을 통과한 단독 1위만 `nextDefault` 로 바꾼다. 바꿀 때만 이력에 추가한다. 보안 리뷰는 허용 후보가 그 하나뿐이라 다른 단독 1위가 생기지 않는다.

`policy_version` 은 행 id, 그 행의 `calculated_at`, 후보 키, 비율, 순위, 기본 후보를 SHA-256 한 64자 hex 다. 유지한 행은 이전 해시를 그대로 둔다.

파일 JSON 칸은 아래만 둔다.

- `recalculated_at`: number, ms
- `account_id`: 목록을 읽은 Codex 계정 id 또는 null
- `catalog`: `{ agent, model, effort }` 배열. effort 없으면 null
- `rows`: 행 id 마다 `id`, `calculated_at`, `held_reason`, `size_weights`, `period`, `candidates`, `distribution`(`ready` 또는 `withheld`), `default_candidate`, `previous_default`, `changed_at`, `change_reason`, `history`, `policy_version`
- `candidates` 원소는 `agent`, `model`, `effort`, `ratio`, `rank`, `verdict`, `issues`, `weighted_cost`, `by_size` 다. `ratio` 는 비율을 만들지 않은 행에서 null 이다.

처음 파일이 없고 목록 읽기가 실패하면 파일을 만들지 않는다. 성공한 쓰기만 `recalculated_at` 을 갱신한다.

### 4. 루프와 문서

`lifecycle.ts` 의 `watchModels` 호출 직후, 같은 `if (!once)` 안에서 `refreshRoutingPolicy` 를 인자 없이 호출한다. 예외는 `ROUTING-POLICY-FAIL` 로 로그하고 삼킨다. `--once` 는 이 호출을 하지 않으므로 파일을 만들지 않는다.

`skills/orch/scripts/loop/orch-loop-foreground.spec.ts` 의 기존 `--once` 가 아닌 모델 감지 사례에 단언을 더한다. 틱이 `MODEL-NEW` 까지 진행한 뒤, 하네스 `tmp` 의 `machine/routing-policy.json` 이 있거나 loop 로그에 `ROUTING-POLICY-FAIL` 이 있다. 기본 경로는 그 하네스의 가짜 `orca` 와 `CODEX_BIN` 을 탄다. 목록을 읽으면 파일을 쓰고, 계정이나 목록이 실패하면 그 로그를 남긴다. 예외가 나도 틱은 막지 않는다. 같은 파일에 `--once` 사례를 하나 더한다. `--once` 는 `routing-policy.json` 을 만들지 않는다. 자식 프로세스는 띄우지 않는다.

`docs/data-schema.md` 의 "머신 폴더에 두는 파일" 표에 `routing-policy.json` 행을 더한다. 칸 이름은 위 JSON 과 같게 적고, 형식의 원본은 `skills/orch/scripts/lib/usage/routing-policy.ts` 머리 주석이라고 적는다. 머리 주석에 그 칸을 적는다. `allocation` 과 `routing.challengers` 문장은 고치지 않는다.

`skills/orch/changes/adaptive-routing-pr1.minor.md` 에 `- ` 로 시작하는 항목 하나만 둔다. 160자 안이고, 상주 루프가 모델 감지 뒤에 하루 한 번 배정 비율과 기본 후보를 머신 폴더의 `routing-policy.json` 에 저장한다는 내용이다.

### 5. 테스트

`routing-policy.spec.ts` 에 고정 입력 테스트를 더한다. 임시 폴더는 `modules/testkit/temp.ts` 의 `tempDir` 을 쓴다.

- Codex 목록의 현재 세대, Legacy, 숨김, effort 미지원 새 세대, 파싱 실패 현재 모델이 카탈로그 규칙과 맞다.
- 보안 리뷰 행은 Sonnet high 하나이고 저장 비율이 1 이다. 다른 행은 세 에이전트가 있다.
- Claude 시작 기록의 `claude-opus-5-6` 은 정식 id 후보로 더해지고, `CLAUDE_FAMILIES` 밖 이름은 빠진다. Grok 은 시드와 시작 기록의 canonical 조합만 있다.
- Codex 목록 읽기 실패는 기존 파일을 유지하고, 파일이 없으면 새로 만들지 않는다.
- 시작 기록 읽기 실패는 이전 Claude 후보를 유지하고 Grok 시드는 남긴다. Codex 목록을 읽었으면 그 후보는 갱신하고 파일을 쓴다.
- 선택 계정이 특정 id 이면 계정 칸이 없거나 다른 시작 행은 빠진다. 반환이 `system-default` 이면 계정 칸이 없는 행은 남는다. Claude 의 `account()` 가 null 이면 이전 Claude 후보만 유지한다.
- 주입한 `rank` 가 지정한 행 id 에서만 예외를 던지면 그 행의 `policy_version` 은 유지되고 다른 행의 비율은 갱신된다.
- `recalculated_at` 이 24시간 안이면 단가, Codex 목록, 시작 기록, 순위 스냅샷 함수가 호출되지 않고 파일은 한 번만 쓰인다. 계정 id 가 달라도 같다.
- 네 후보 순위가 1, 2, 없음, 없음인 행의 저장 비율이 0.625, 0.325, 0.025, 0.025 다. 단독 1위는 기본 후보와 이력을 바꾸고, 공동 1위와 순위 없음은 이력을 늘리지 않는다.
- 순위가 없고 바꾼 표의 첫 후보가 허용 집합에 없으면 `distribution` 은 `withheld` 이고 후보 `ratio` 는 null 이다.

순위 입력은 테스트가 만든 `recommendationSnapshot` 반환 형태를 주입한다. 실제 저장소 기록과 `codex` 프로세스는 쓰지 않는다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/usage/routing-policy.spec.ts skills/orch/scripts/core/routing-candidates.spec.ts skills/orch/scripts/loop/orch-loop-foreground.spec.ts
node export-only-skills/korean-check/scripts/check.ts --diff origin/main -- docs/data-schema.md
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/usage/routing-policy.ts` | 수정 |
| `skills/orch/scripts/lib/usage/routing-policy.spec.ts` | 수정 |
| `skills/orch/scripts/core/routing-candidates.ts` | 수정 |
| `skills/orch/scripts/loop/lifecycle.ts` | 수정 |
| `skills/orch/scripts/loop/orch-loop-foreground.spec.ts` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/adaptive-routing-pr1.minor.md` | 신규 |
