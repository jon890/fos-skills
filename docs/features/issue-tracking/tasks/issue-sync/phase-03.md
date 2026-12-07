# Phase 03. 상주 루프의 이슈 단계와 닫기

**Execution profile**: standard

## 목표

상주 루프가 틱마다 `syncIssues` 를 불러 새 기능 항목에 이슈를 만들고, 남은 `prepared` 기록을 연결하고, 보드와 기록을 비교해 이슈를 닫는다.

**범위 외**: 맡음, 놓음, 넘김 명령(두 맥 협업이 이미 만들었다. REQ10 은 그 명령을 그대로 쓰고 닫기 판단에서 넘기는 중을 존중하는 것만 이 phase 가 맡는다).

## 컨텍스트

**요구사항**: REQ1(스펙 PR 머지 뒤 첫 틱의 만들기), REQ5, REQ10(넘기는 중이거나 다른 맥이 맡은 이슈를 닫지 않는다)

**근거 문서**: `docs/features/issue-tracking/design.md` 의 "이슈를 만드는 때", "닫기", "실패와 일관성"

- 단계 파일 꼴은 `loop/steps/task-links.ts` 다. `loop/orch-loop.ts` 의 머리 주석 "틱" 목록과 느린 틱 묶음(`if (slow)`)에 한 줄을 더한다. 보드를 읽는 단계라 느린 틱에 둔다.
- 알림은 `lib/run-notice.ts` 의 `sendNotice(kind, null, text, ctx.primary)` 다. 줄의 첫 낱말이 kind 다.
- 보드 읽기는 `lib/board.ts` 의 `readBoard(boardPath(repo))` 다. 읽지 못하면 그 틱에는 닫지 않는다.
- 기능 항목 판단은 `core/feature-stages.ts` 의 `isFeatureItem`, 완료 판단은 같은 파일의 `finalFeatureStageFinished` 와 같은 규칙(`feature-final-pr` 가 `merged-pr` 에 든다)이다.
- 보내는 인계 기록은 `lib/handoff-records.ts` 의 `readRecords(repo)` 에서 `role === 'send'` 이고 항목이나 이슈가 같은 것이다.
- 닫기 전 맡음 판정은 `lib/claims.ts` 의 `readClaims` 다. 다른 맥이 맡았거나 넘기는 중이면 `ISSUE-CLOSE-HOLD` 다.
- 설정도 기록도 없는 저장소에서는 gh 와 Orca 를 부르지 않는다. `tests/loop-order` 의 기대 결과가 그대로여야 한다.
- `orch board del`(`board/board-edit.ts`)은 지우기 전에 이슈를 연결한 항목의 상태, `merged-pr`, `feature-final-pr` 를 이슈 기록에 적는다.

## 의도 메모

- 닫기를 길마다 넣지 않고 루프 한 곳에서 비교한다(설계 결정 5).
- 보드에 `issue` 칸이 있는데 기록이 없는 항목은 같은 저장소이고 만들 수 있는 저장소일 때만 `linked` 로 더한다. 아니면 `skipped` 로 한 번 알린다.

## 작업 항목

### 1. `skills/orch/scripts/lib/issues.ts` 에 `syncIssues(repo): Promise<string[]>`

만들기 대상 항목마다 `ensureIssue`, `prepared` 기록의 보드 연결과 24시간 `ISSUE-ORPHAN`, `linked` 기록의 닫기 판단(`core/issue-text.ts` 의 `closeDecision`), 완료 닫기는 `머지된 PR: #12, #15` 댓글 뒤 `state_reason=completed`, 삭제 닫기는 `not_planned` 와 `ISSUE-CLOSED <항목> <주소> not-planned`. 이미 닫힌 이슈는 `closed` 로만 둔다.

### 2. `skills/orch/scripts/loop/steps/issues.ts` 신규와 `loop/orch-loop.ts` 등록

### 3. `skills/orch/scripts/board/board-edit.ts` 의 del 기록

### 4. 테스트 `skills/orch/tests/issues-sync.spec.ts` 신규

시나리오 이름 예: `test('항목이 done 이 되면 머지된 PR 목록 댓글을 달고 이슈를 완료로 닫는다', ...)`.
- done 닫기와 PR 목록 댓글, 중간 단계 PR 머지(doing 유지)에서 닫지 않음.
- 한 틱만 없음은 닫지 않고, 두 틱 연속 없음은 계획 안 함으로 닫고 알림.
- 보내는 인계 기록이 있는 삭제는 `handed-off` 로 두고 닫지 않음.
- 다른 맥이 맡았거나 넘기는 중이면 `ISSUE-CLOSE-HOLD`.
- 보드 읽기 실패에서 닫지 않음.
- `feature-final-pr` 를 본 뒤 지운 항목은 완료로 닫음. `orch board del` 이 기록에 상태를 남김.
- 스펙 PR 머지로 `feature` 칸이 채워진 항목에 첫 틱이 이슈를 만듦.
- 설정과 기록이 없으면 gh 호출이 없음.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/issues-sync.spec.ts skills/orch/tests/issues.spec.ts skills/orch/tests/board-edit.spec.ts skills/orch/tests/loop-order.spec.ts skills/orch/tests/orch-loop-import.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/issues.ts` | 수정 (`syncIssues`) |
| `skills/orch/scripts/loop/steps/issues.ts` | 신규 |
| `skills/orch/scripts/loop/orch-loop.ts` | 수정 (단계 등록과 머리 주석) |
| `skills/orch/scripts/board/board-edit.ts` | 수정 (del 전 기록) |
| `skills/orch/tests/issues-sync.spec.ts` | 신규 |
