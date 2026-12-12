# Phase 01. 순수 판단: 결정 블록, 질문 전달 꼴, 분배 단계 조건 지우기

**Execution profile**: standard

## 목표

질문 전달의 메시지 꼴과 상태 전이, 시각 판단을 파일과 네트워크 없이 정하고, 사람 없는 인스턴스의 단계 조건을 분배에서 지운다.

**범위 외**: 기록 파일, 송신, `--sync` 연결(phase 02), 문서(phase 03).

## 컨텍스트

**요구사항**: REQ18, REQ19

**근거 문서**: `docs/features/instance-distribution/spec.md`, `docs/features/instance-distribution/design.md` 의 "질문 전달(PR4)" "메시지" "다시 보내기와 주소 변경" "대기 목록과 분배 판단(PR2)".

- 결정 블록 함수는 `skills/orch/scripts/worker/worker-ask.ts` 의 `questionLines`, `decisionBlocks`, `decisionProblems`, `blockProblems`, `missingAnswers`, `MAX_BLOCKS`, `LINE_BREAK` 이다. `blockProblems` 의 시안 파일 확인(`isFile`)은 core 가 파일을 읽지 않도록 인자로 받는다.
- 메시지 머리 꼴은 `lib/handoff-records.ts` 의 `fieldsOf` 와 같은 `키: 값` 줄이다. 본문 첫 줄은 `orch-relay v1`.
- 분배 판단은 `core/distribute.ts` 의 `eligibility`, `pickInstance`, `decided`, `hasDesignSection`, 실행은 `lib/distribute.ts` 의 `handOver`, `reserveInstance`, `isLoopNone` 이다.

## 의도 메모

- 결정 블록 모듈은 시안 파일 확인을 콜백으로 받는다. core 층은 파일을 읽지 않는다.
- `unattended` 키는 검사에서 계속 받되 값은 쓰지 않는다(옛 설정 호환).

## 작업 항목

### 1. `skills/orch/scripts/core/decision-blocks.ts` 새 모듈

`decisionLines`, `decisionBlocks`, `decisionProblems(question, { isFile })`, `missingAnswers`, `MAX_DECISION_BLOCKS`, `hasPreviewLine` 을 내보낸다. `worker/worker-ask.ts` 는 이 모듈을 부른다. 출력 문구는 그대로다.

### 2. `skills/orch/scripts/core/relay.ts` 새 모듈

- 제목 다섯(`[orch 질문]`, `[orch 답]`, `[orch 받음]`, `[orch 질문 닫힘]`, `[orch 가져오기]`)의 `formatRelay`/`parseRelay`. 틀린 꼴은 null.
- 질문 번호 `relayId(handoff, n)` 와 `nextSeq(ids, handoff)`, 본문 해시 `bodyHash`(sha256 앞 12자).
- 받은 질문의 판정 `questionVerdict(record, msg)`(`new`, `duplicate`, `stale`, `revise`), 받은 답의 판정 `answerVerdict(record, msg)`(`apply`, `again`, `already-closed`, `stale`, `followup`).
- 다시 보내기 판단 `resendAction({ sentAt, retriedAt, ackedAt, noticedAt }, now)` → `resend` / `notice` / null. 30분(`RETRY_MS`).
- 질문 본문 검사 `askProblems(kind, body, { absolutePaths })`: `시안:` 줄, 이 머신 절대경로, confirm 의 GitHub 주소.

### 3. `core/distribute.ts` 와 `lib/distribute.ts` 의 단계 조건 지우기

`decided`, `hasDesignSection`, `needs-decision`, `isLoopNone`, `baseSpec` 의 `hasDesign` 을 지우고 `pickInstance(list, counts)` 로 바꾼다. `eligibility` 의 되돌아온 기능 예외를 지워 받은 기록이 있으면 늘 `received` 다.

### 4. 테스트

`tests/core-decision-blocks.spec.ts`, `tests/core-relay.spec.ts`(꼴 왕복, 틀린 꼴, 판정 표, 시각 표), `tests/core-distribute.spec.ts` 갱신(사람 없는 인스턴스도 상한만으로 고름, `needs-decision` 없음, 되돌아온 기능은 `received`, 머신 설정 `unattended` 키가 있어도 설정 오류가 아님). `tests/distribute-tick-receive.spec.ts` 와 `tests/distribute-tick.spec.ts` 에서 `needs-decision` 과 되돌아온 뒤 다시 넘기는 사례를 새 규칙(스펙 확인 전 단계와 지시서 읽기 실패도 넘김, 되돌아온 기능은 `received`)으로 바꾼다.

## 검증

```bash
node --test skills/orch/tests/core-decision-blocks.spec.ts skills/orch/tests/core-relay.spec.ts skills/orch/tests/core-distribute.spec.ts skills/orch/tests/worker-ask.spec.ts skills/orch/tests/distribute-tick-receive.spec.ts skills/orch/tests/distribute-tick.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/core/decision-blocks.ts` | 신규 |
| `skills/orch/scripts/core/relay.ts` | 신규 |
| `skills/orch/scripts/core/distribute.ts` | 수정 |
| `skills/orch/scripts/lib/distribute.ts` | 수정 |
| `skills/orch/scripts/worker/worker-ask.ts` | 수정 |
| `skills/orch/tests/core-decision-blocks.spec.ts` | 신규 |
| `skills/orch/tests/core-relay.spec.ts` | 신규 |
| `skills/orch/tests/core-distribute.spec.ts` | 수정 |
| `skills/orch/tests/distribute-tick-receive.spec.ts` | 수정 |
| `skills/orch/tests/distribute-tick.spec.ts` | 수정 |
| `skills/orch/tests/distribute-driver.ts` | 수정 |
| `skills/orch/tests/machine-config.spec.ts` | 수정 |
