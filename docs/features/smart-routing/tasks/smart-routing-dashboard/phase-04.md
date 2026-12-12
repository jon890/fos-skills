# Phase 04. 화면 데이터와 로컬 서버, orch dashboard 명령

**Execution profile**: standard

## 목표

`orch dashboard` 가 127.0.0.1 에 읽기 전용 서버를 띄우고, 네 탭 화면이 저장소와 기간에 맞춘 JSON 을 그린다.

**범위 외**: 순위와 판정 표시(PR 3).

## 컨텍스트

**요구사항**: REQ6, REQ7, REQ8, REQ9, REQ10, REQ11, REQ12, REQ13, REQ14, REQ15, REQ21

**근거 문서**: `docs/features/smart-routing/design.md` 의 "화면 API", "실패와 일관성", `docs/features/smart-routing/spec.md` DECISION7, DECISION9, DECISION16, DECISION25~DECISION27, DECISION33

- 등록 저장소는 `orca repo list` 의 경로다(`lib/feedback-loop.ts` 의 `feedbackRepos` 와 같은 명령). 각 저장소의 orch 루트는 `<주 checkout>/.orch` 이고, 서버를 띄운 저장소만 `ORCH_DIR` 을 따른다.
- 진행 중인 작업은 `state/launched-workers/*.json` 가운데 `completion` 이 `none` 이 아닌 dispatch 다.
- 한도 카드는 등록 저장소의 `state/limit-cycles.json` 을 합쳐 계정마다 아직 초기화되지 않은 비율 주기의 `max_used` 를 보인다.

- Codex 보정 값은 `lib/codex-token-factor.ts` 의 `readCodexFactor` 로 읽기만 하고 없으면 null 이다. `codexTokenFactor` 는 파일을 만들어 쓰지 않는다.
- 진행 중인 작업은 띄우기 기록의 워크트리와 dispatch 시작부터 지금까지를 `lib/session-tokens.ts` 의 `sessionTokens` 로 읽는다. 한도 비율은 같은 주기에 넣어 `limitShares` 로 계산한다.
- 같은 dispatch 가 끝난 기록에 있으면 진행 중 목록에서 뺀다(정리 전 머지된 작업이 두 번 나오지 않게).
- 진행 중인 작업의 처리 로그는 띄우기 기록과 `liveEvents` 로 기록 꼴을 만들어 `timeline` 에 넘긴다.
- 로컬 테스트 기록은 작업 브랜치가 같고 시각이 첫 dispatch 와 끝 사이인 줄을 그 작업 몫으로 더한다. 원격 실행은 기록하지 않는다.
- 기간이 "전체" 면 바로 앞 기간 값은 "앞 기간 없음" 이다.
- 손상 줄은 저장소마다 세어 "손상 줄 N개" 로 보인다.
- 등록 저장소 목록은 `ORCH_DASHBOARD_REPOS`(줄로 나눈 경로) 가 있으면 그것을 쓴다. 테스트와 스크린샷용이다.

## 의도 메모

- 서버는 GitHub 를 부르지 않는다. 요청마다 기록 파일을 다시 읽는다.
- Host 머리가 `127.0.0.1:<포트>` 나 `localhost:<포트>` 가 아니면 403, GET 밖은 405 다.
- 포트가 쓰이면 `DASHBOARD-PORT-BUSY <포트>` 와 `--port` 안내를 내고 1 로 끝난다.

## 작업 항목

### 1. `skills/orch/scripts/lib/dashboard-data.ts`

저장소 목록, 기간 계산(로컬 월요일 0시), 기록 읽기, 탭마다 JSON(`repos`, `overview`, `candidates`, `tasks`, `taskLog`, `diagnosis`)을 만든다. 빈 값은 `{value: null, reason}` 이다.

### 2. `skills/orch/scripts/dashboard/orch-dashboard.ts`, `skills/orch/scripts/dashboard/page.html`

서버와 화면. 화면은 외부 주소 없는 HTML 한 파일이다.

### 3. `skills/orch/scripts/lib/commands.ts`

`{ group: 'dashboard', verb: null, script: 'dashboard/orch-dashboard.ts', ... }` 를 더한다.

### 4. 문서와 변경 조각

`skills/orch/references/agent-selection.md` 실측 기록 절에 화면 명령을 적고, `skills/orch/changes/smart-routing-dashboard.minor.md` 를 더한다.

### 5. 테스트

- `skills/orch/tests/dashboard-data.spec.ts`: 빠진 작업 수, 저장소 합계의 PR 몫과 코디네이터 몫, 진단의 코디네이터 비율, 기록을 더한 뒤 다시 읽기, orch 루트 파일이 바뀌지 않음, 정리 전 머지 작업의 중복 제거도 본다. 저장소 둘의 기록으로 개요, 작업 목록(진행 중, 기간 안, 코디네이터 행), 진단, 후보, 기록 없는 저장소, 빈 값 이유.
- `skills/orch/tests/orch-dashboard.spec.ts`: 임의 포트로 띄워 주소 줄이 127.0.0.1 인지, 다른 인터페이스 주소로 접속이 거부되는지, GET 응답, POST 405, 잘못된 Host 403, 포트 충돌 종료. PATH 앞에 부르면 실패하는 가짜 `gh` 를 둔다.

## 검증

```bash
node --test skills/orch/tests/dashboard-data.spec.ts skills/orch/tests/orch-dashboard.spec.ts skills/orch/tests/core-boundary.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/dashboard-data.ts` | 신규 |
| `skills/orch/scripts/dashboard/orch-dashboard.ts` | 신규 |
| `skills/orch/scripts/dashboard/page.html` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/references/agent-selection.md` | 수정 |
| `skills/orch/changes/smart-routing-dashboard.minor.md` | 신규 |
| `skills/orch/tests/dashboard-data.spec.ts` | 신규 |
| `skills/orch/tests/orch-dashboard.spec.ts` | 신규 |
| `skills/orch/scripts/lib/coordinator-tokens.ts` | 수정 (실제 기록 크기에 맞춘 조각 읽기와 경로 기억) |
| `skills/orch/tests/coordinator-tokens.spec.ts` | 수정 |
