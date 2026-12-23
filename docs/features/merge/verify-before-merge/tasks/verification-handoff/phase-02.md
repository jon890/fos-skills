# Phase 02. 인계 메시지에 검증 기록을 넣고, 맡기 전에 저장한다

**Execution profile**: standard

## 목표

기능을 넘기면 독립 검증 기록도 함께 넘어가 받은 맥에서도 머지가 보류되게 한다. 옛 버전이 기록 없이 기능을 맡는 경우를 막는다.

**범위 외**: 회신이 없을 때의 알림.

## 컨텍스트

송신과 수신은 `skills/orch/scripts/board/board-handoff.ts`, 메시지 형식은 `skills/orch/scripts/lib/distribution/handoff-records.ts` 가 갖는다. 옛 `parseMessage` 는 첫 줄이 `orch-handoff v1` 이 아니면 메시지를 버린다.

**요구사항**: REQ13

**근거 문서**: `docs/features/merge/verify-before-merge/design.md` 의 "맥 사이 인계"

## 의도 메모

- 머지 큐는 모든 PR 에 `merge` 사건을 적는다. `merge` 말고 다른 사건이 있는 기록만 넘길 검증으로 본다.
- 넘긴 브랜치의 거절은 저장 함수의 추가 동작에 둔다. 부르는 쪽마다 확인하면 뒤 PR 의 결과 기록이 빠뜨릴 수 있다. 머지 큐의 `merge` 사건은 거절하지 않는다.
- 사건의 이유와 근거는 자유 글이고 메시지에서는 base64url 이라 경계 검사가 읽지 못한다. 보내기 전에 비공개 낱말을 검사한다.

## 작업 항목

### 1. `core/verification.ts` 에 합치기 규칙을 둔다

`hasVerification(events)` 와 `receiveEvents(mine, incoming, stop)`. 사건 `id` 로 합치고, 이번에 처음 합친 담당자가 진행 중이면 `stopped` 를 붙인다.

### 2. `handoff-records.ts` 의 메시지에 `verifications` 칸을 둔다

칸이 있으면 첫 줄은 `orch-handoff v2`, 없으면 `v1` 이다. 칸이 깨졌거나 버전과 맞지 않으면 버린다. 기록에 `verificationTargets` 와 `messageVersion` 을 둔다.

### 3. `board-handoff.ts` 의 송신

넘길 브랜치(항목, worker 줄, 지시서, 머지되지 않은 PR 줄)를 기록에 먼저 저장하고, 브랜치마다 잠금 안에서 읽어 메시지에 넣는다. PR 줄의 브랜치를 찾지 못하면 보내지 않는다.

### 4. `board-handoff.ts` 의 수신

보드에 올리기 전에 기록을 저장하고, 실패하면 맡지 않고 다음 `--sync` 에서 다시 받는다. 되돌아온 기능을 맡으면 앞 송신의 `verificationTargets` 를 지운다.

### 5. 테스트와 문서

`handoff-verification.spec.ts` 가 두 임시 저장소와 가짜 전송으로 본다. 옛 버전은 바꾸기 전 `parseMessage` 를 고정한 자료로 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/board/handoff-verification.spec.ts skills/orch/scripts/board/handoff-transfer.spec.ts skills/orch/scripts/core/verification.spec.ts skills/orch/scripts/lib/verification
node scripts/run-tests.ts --tsc-only
```

모두 통과한다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/core/verification.ts` | 수정 |
| `skills/orch/scripts/core/verification.spec.ts` | 수정 |
| `skills/orch/scripts/lib/verification/store.ts` | 수정 |
| `skills/orch/scripts/lib/verification/store.spec.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/handoff-records.ts` | 수정 |
| `skills/orch/scripts/board/board-handoff.ts` | 수정 |
| `skills/orch/scripts/board/handoff-verification.spec.ts` | 신규 |
| `skills/orch/tests/fixtures/issues-github.ts` | 수정 |
| `skills/orch/tests/fixtures/handoff-parse-v1.ts` | 신규 |
| `docs/features/orch/multi-mac/design.md` | 수정 |
| `docs/features/merge/verify-before-merge/design.md` | 수정 |
| `docs/data-schema.md` | 수정 |
