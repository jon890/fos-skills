# Phase 03. 단추와 결과 줄, 알림

**Execution profile**: standard

## 목표

`u` 를 누르면 입력란을 거치지 않고 회차가 돌고 결과나 실패 이유가 한 줄로 보인다.

**범위 외**: 예시 사진. 질문의 답을 찾는 `parseQuestions`, `queryQuestions` 는 고치지 않는다.

## 컨텍스트

단축키 줄은 `extensions/work-board/hooks/register.js` 의 `shortcut-row` 다. 프로세스 실행과 시간 초과 처리는 같은 파일의 `loadApprovalSelf` 를 따른다.

**요구사항**: REQ10

**근거 문서**: `docs/features/board/board-refresh/spec.md`, `docs/features/board/board-refresh/design.md`

## 의도 메모

- 결과 줄은 요약만 읽는다. 요약이 없는 실패(worker 창, 메인 확인 실패, 90초 초과)만 창이 기억하고, 그 뒤의 요약이 오면 버린다.
- 결과 줄의 실패 이유는 40자에서 자른다. 전체 이유는 알림에만 있다.
- 대조 뒤의 알림은 창이 기억한 회차 번호와 요약의 `answers` 가 겹칠 때 띄우고 그 번호를 버린다. 창을 다시 불러오면 번호를 잊어 띄우지 않는다.

## 작업 항목

### 1. `extensions/work-board/hooks/refresh-line.js`

- `refreshLine(view, failure, now)`: 결과 줄의 글.
- `refreshToast(summary)`: 알림의 글.
- 바꾼 것과 확인할 것이 모두 0 이고 대조할 것도 없을 때만 `맞출 것이 없어요` 다. 오늘이 아닌 때는 날짜를 붙인다.

### 2. `extensions/work-board/hooks/register.js`

`정할 것 묻기` 다음에 단추를 두고, 단축키 줄 바로 위에 결과 줄을 흐리게 둔다. 요약은 보드 파일과 같은 5초 주기로 읽는다.

### 3. 테스트

- `extensions/work-board/tests/refresh-line.spec.ts`: 문구와 긴 이유.
- `extensions/work-board/tests/refresh-pane.spec.ts`: 두 번 누르기, 겹침, 실패, 시간 초과, worker 창, 대조 뒤 알림, 요약이 없거나 깨졌을 때.
- `pane.test.ts`, `version.test.ts`: 단축키 줄의 순서.

## 검증

```bash
node --test --test-concurrency=2 extensions/work-board/tests/refresh-line.spec.ts extensions/work-board/tests/refresh-pane.spec.ts
claude plugin test . # extensions/work-board/tests/pane.test.ts extensions/work-board/tests/version.test.ts 를 포함한다
node scripts/run-tests.ts --changed --concurrency 2
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `extensions/work-board/hooks/refresh-line.js` | 신규 |
| `scripts/repo-checks/runtime-policy.json` | 수정 (JS 허용 목록에 한 줄) |
| `extensions/work-board/hooks/register.js` | 수정 |
| `extensions/work-board/tests/refresh-line.spec.ts` | 신규 |
| `extensions/work-board/tests/refresh-pane.spec.ts` | 신규 |
| `extensions/work-board/tests/pane.test.ts` | 수정 |
| `extensions/work-board/tests/version.test.ts` | 수정 |
