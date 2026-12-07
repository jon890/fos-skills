# Phase 03. `orch board issue` 명령, 요청 연결, 설정을 켤 때의 기존 항목 목록

**Execution profile**: standard

## 목표

코디네이터가 `orch board issue <항목> [--attach <번호 또는 주소>]` 로 이슈를 만들거나 붙인다.
요청으로 올린 기능 항목의 이슈는 요청 기록과 요청 답에 보인다. `orch config set issues.enabled true` 는 그 순간의 기능 항목을 기존 항목으로 남긴다.

**범위 외**: 루프(phase 04), 띄우기(phase 05).

## 컨텍스트

**요구사항**: REQ2(baseline), REQ4, REQ7(명령의 Project 다시 넣기), REQ8(`--attach`)

**근거 문서**: `docs/features/issue-tracking/design.md` 의 "요청 연결", "명령과 출력", "이슈를 만드는 때"

- 명령 등록은 `lib/commands.ts` 의 board 묶음에 `issue` 를 더하고 `board/board-issue.ts` 가 받는다(`board/board-claim.ts` 의 꼴, `guardWrite` 포함).
- 요청 기록은 `lib/requests.ts` 의 `RequestRecord`, `readRequestStrict` 의 꼴 검사, `requestText`, `requestResponse` 를 고친다. 기록 쓰기는 같은 파일의 `withFileLock(recordFile(...))` 안에서 `response_version` 을 올린다(`markAckNoticed` 의 꼴).
- 요청 항목 찾기는 `requestOfItem(repo, item)` 이다.
- 설정 저장은 `lib/config.ts` 의 `updateConfig` 이고, 명령은 `config/orch-config.ts` 다. 저장 뒤 바뀐 키가 `issues.enabled` 면 `lib/issues.ts` 의 `recordBaseline` 이나 `dropBaseline` 을 부른다.

## 작업 항목

### 1. `lib/issues.ts` 에 요청 연결, `recordBaseline`, `dropBaseline`

baseline 이 없는데 설정이 켜진 저장소를 처음 다루면 그때의 목록을 남기고 `ISSUE-BASELINE <저장소>: ...` 를 한 번 낸다.

### 2. `lib/requests.ts` 의 `issue` 칸과 `linkRequestIssue(repo, number, url)`

### 3. `board/board-issue.ts` 신규와 `lib/commands.ts` 등록

`orch board issue <항목>` 은 `ensureIssue` 를 `force` 로 부르고 Project 넣기가 실패했던 기록이면 다시 넣는다. `--attach` 는 `attachIssue` 다. 종료 코드 0 성공, 1 거절이나 건너뜀, 2 사용법.

### 4. `config/orch-config.ts` 의 baseline 분기

### 5. 참조 문서

- `skills/orch/references/board.md` 의 "이슈와 맡은 쪽" 에 이슈를 만드는 때, `orch board issue`, `--attach`, 닫기를 적는다.
- `skills/orch/references/multi-mac.md` 의 "맡음과 인계" 에 이슈를 연결하는 길이 `orch board issue` 라는 한 줄과 이슈 기능에도 `self` 와 `owner` 가 필요하다는 한 줄을 더한다.
- `skills/orch/references/requests.md` 에 요청 조회와 답의 이슈 줄을 적는다.

### 6. 테스트 `skills/orch/tests/issues-command.spec.ts` 신규

시나리오 이름 예: `test('요청으로 올린 기능 항목의 이슈는 요청 조회와 응답에 보이고 이슈 본문에는 요청 글이 없다', ...)`.
- REQ4: 요청 기록이 있는 항목에서 만든 뒤 `orch request show` 글과 `requestResponse` 에 이슈가 있고, 만들기 인자에 요청 제목과 보낸 저장소가 없다. 요청 기록의 `response_version` 이 오른다.
- REQ4: 기능 항목이 아닌 요청 항목(요청을 받기만 한 항목)은 루프 대상이 아니고 `orch board issue` 도 기능 항목이 아니라고 거절한다.
- REQ7: Project 넣기가 실패한 뒤 `orch board issue` 가 다시 넣고 `ISSUE-PROJECT-ADDED` 를 낸다.
- REQ8: `--attach 7` 로 진행 중인 항목에 붙이면 보드에 링크가 보이고 새 이슈 만들기 호출이 없다. 다른 쪽이 맡았으면 `CLAIM-REFUSED` 와 종료 코드 1, 보드 그대로.
- REQ2: `orch config set issues.enabled true` 뒤 기존 기능 항목은 기록의 `baseline` 에 있고, `orch config set issues.enabled false` 는 그 값을 지운다. 설정 파일을 직접 고친 경우 `ISSUE-BASELINE` 이 한 번 나온다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/issues-command.spec.ts skills/orch/tests/issues.spec.ts
node export-only-skills/korean-check/scripts/check.ts skills/orch/references/board.md skills/orch/references/multi-mac.md skills/orch/references/requests.md
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/issues.ts` | 수정 (요청 연결, baseline) |
| `skills/orch/scripts/lib/requests.ts` | 수정 (`issue` 칸) |
| `skills/orch/scripts/board/board-issue.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 (board issue 등록) |
| `skills/orch/scripts/config/orch-config.ts` | 수정 (baseline 분기) |
| `skills/orch/references/board.md` | 수정 |
| `skills/orch/references/multi-mac.md` | 수정 |
| `skills/orch/references/requests.md` | 수정 |
| `skills/orch/tests/issues-command.spec.ts` | 신규 |
