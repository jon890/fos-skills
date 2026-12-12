# Phase 03. 안내 문서와 설정 스키마

**Execution profile**: standard

## 목표

원격 코디네이터와 맥 코디네이터가 질문 전달 절차를 문서로 따르게 하고, 새 기록 꼴을 설정 스키마에 적는다.

**범위 외**: 코드.

## 컨텍스트

**요구사항**: REQ13

**근거 문서**: `docs/features/instance-distribution/design.md` 의 "다른 기능의 규칙 변경" PR4 행.

## 작업 항목

### 1. `skills/orch/references/unattended.md`

"받는 일" 의 단계 제한을 지우고 "사용자 결정이 필요할 때" 를 `orch relay ask` 절차로, 머지 보류도 같은 절차로, "되돌림이 실패했을 때" 를 가져오기 실패로 바꾼다. 밤사이 기록을 쓰지 않는다는 줄을 더한다. 절 이름 "홈서버 코디네이터" 를 "원격 인스턴스 코디네이터(PR3)" 로 고친다.

### 2. `skills/orch/references/multi-mac.md`, `skills/orch/references/replying.md`, `docs/features/multi-mac/design.md`

`--return` 을 가져오기 전용으로, `--pull` 과 `orch relay` 를 더하고 되돌림 안내 문장을 지운다. `RELAY-*` 알림의 할 일을 적는다. 설계 메시지 목록에 질문 전달 제목 넷과 `[orch 가져오기]` 를 더하고 경계가 여는 호출은 그대로라고 적는다.

### 3. `docs/data-schema.md`

질문 기록 `state/relay/` 와 인계 기록의 가져오기 칸을 더하고, 머신 설정 인스턴스 항목의 `unattended` 를 쓰지 않는 키로 적는다.

### 4. 머리 주석과 변경 조각

`board/board-handoff.ts`, `lib/address-notice.ts`, `core/machine-config.ts` 머리 주석의 절 이름을 고치고 `skills/orch/changes/unattended-question-relay.minor.md` 를 더한다.

## 검증

```bash
grep -rn "홈서버 코디네이터" skills/orch/references skills/orch/scripts || true
node export-only-skills/korean-check/scripts/check.ts skills/orch/references/unattended.md
node scripts/run-tests.ts --changed
```

**테스트 예외**: 문서만 바꾼다. 문서 대조 테스트는 `--changed` 가 고른다.

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/references/unattended.md` | 수정 |
| `skills/orch/references/multi-mac.md` | 수정 |
| `skills/orch/references/replying.md` | 수정 |
| `docs/features/multi-mac/design.md` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/scripts/lib/address-notice.ts` | 수정 |
| `skills/orch/scripts/board/board-handoff.ts` | 수정 |
| `skills/orch/scripts/core/machine-config.ts` | 수정 |
| `skills/orch/changes/unattended-question-relay.minor.md` | 신규 |
