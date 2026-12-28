# Phase 01. 대조 자료, 알림, 답 받기

**Execution profile**: standard

## 목표

글로 적은 조건과 표식 없는 PR 을 메인 세션이 대조하고, 코드가 틀린 답을 거절한 뒤 목록의 판정에 반영한다.

**범위 외**: 체크, 댓글, 닫기, 짧은 맡음, 첫 답(`start`), 되돌리기(`undo`), 화면.

## 컨텍스트

**요구사항**: REQ3, REQ8

**근거 문서**: `docs/features/board/board-refresh/spec.md`, `docs/features/board/board-refresh/design.md` 의 "메인 세션의 대조"

- 판정은 `skills/orch/scripts/lib/board/issue-conditions.ts` 의 `judgeIssue` 가 한다. PR 의 표식만 근거로 쓰고 있다.
- PR 본문은 회차 기록에 저장하지 않는다. 본문과 바뀐 파일은 자료로 고른 PR 만 따로 읽는다.
- 회차 잠금은 `refreshStore(file, repo).lock` 과 `lockBefore` 다. 자료와 답은 이 잠금 안에서만 쓴다.

## 의도 메모

- 답은 PR 의 제목과 본문의 해시, 댓글의 고친 시각에 묶어 저장한다. 바뀐 PR 의 답은 읽을 때 저절로 쓰이지 않는다. 답을 받은 뒤 GitHub 를 읽지 못해도 저장할 수 있다.
- 체크 칸 없이 글로 적은 조건은 하나로 묶어 묻고, 체크 표시를 뺀 이슈 본문의 해시에 묶는다.
- 기존 `guardWrite` 는 Run 만 비교해 worker 를 막지 못한다. `answer` 는 `readCaller` 가 코디네이터로 확인한 때만 받는다.
- 네 번(첫 알림과 다시 알림 세 번) 알린 자료는 그대로 두고 다음 쌍으로 넘어간다. 한 쌍이 뒤의 쌍을 막지 않는다.
- 끝까지 읽지 못한 회차는 자료를 만들거나 알리지 않는다.

## 작업 항목

### 1. `issue-compare.schema.ts`, `issue-compare.ts`

저장 형식과 읽기, 쓰기. 물을 쌍 고르기, 이슈 단위로 한 번 더 묻기, 자료 만들기, 답 검사(`checkAnswers`), 알림 차례. 상태 이름 `issue-compare.json` 을 `state-folders.ts` 의 board 에 더한다.

### 2. `condition-query.ts`

`PrFact` 에 제목과 `rev`(제목과 본문의 해시), 댓글에 `rev` 와 마지막 편집자를 더한다. `readPrTexts` 가 고른 PR 의 본문과 파일 이름을 읽는다. `rev` 가 없는 옛 기록의 PR 은 다시 읽는다.

### 3. `issue-conditions.ts`, `board-refresh.ts`

저장한 답을 근거로 조건을 채운다. 회차가 목록을 만든 뒤 자료를 고르고 메인 Run 에 알린다. 설정을 끄면 자료를 지운다.

### 4. `board-conditions.ts`

`--pending`, `--pending --pr <번호>`, `answer --file <JSON>`. 답한 뒤 목록을 다시 판정한다. `--dry-run` 은 첫 자료의 쌍 수와 글자 수를 표준 오류에 낸다.

### 5. 테스트

`issue-compare.spec.ts` 에 거절하는 답마다 하나, 다시 고르지 않는 기준, 이슈 단위 재질문, 알림 횟수, 메인이 없는 저장소, 설정을 끈 저장소, worker 거절, 권한 없는 글 제외를 둔다. 모든 회차와 답에서 GitHub 쓰기 호출이 0건인지 본다. 가짜 GitHub 는 `issue-conditions.spec.ts` 에서 테스트 도우미 `conditions-world.ts` 로 옮겨 함께 쓴다.

## 검증

```bash
node --test skills/orch/scripts/lib/board/issue-compare.spec.ts skills/orch/scripts/lib/board/issue-conditions.spec.ts
npx tsc --noEmit
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board/issue-compare.ts` | 신규 |
| `skills/orch/scripts/lib/board/issue-compare.schema.ts` | 신규 |
| `skills/orch/scripts/lib/board/issue-compare.spec.ts` | 신규 |
| `skills/orch/tests/helpers/conditions-world.ts` | 신규 |
| `skills/orch/scripts/lib/board/issue-conditions.ts` | 수정 |
| `skills/orch/scripts/lib/board/issue-conditions.spec.ts` | 수정 |
| `skills/orch/scripts/lib/github/condition-query.ts` | 수정 |
| `skills/orch/scripts/lib/state-folders.ts` | 수정 (상태 이름) |
| `skills/orch/scripts/board/board-conditions.ts` | 수정 |
| `skills/orch/scripts/board/board-refresh.ts` | 수정 |
| `skills/orch/scripts/lib/commands.ts` | 수정 (사용법, 쓰기 여부) |
| `skills/orch/scripts/lib/help/board.ts` | 수정 |
| `docs/data-schema.md` | 수정 (생성) |
