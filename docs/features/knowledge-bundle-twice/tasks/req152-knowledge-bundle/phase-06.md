# Phase 06. 세션 마무리에 묶음 준비 연결

**Execution profile**: standard

## 목표

보드와 채팅에서 세션을 마무리할 때 방금 적은 지식까지 검사하고, 묶음 출력이 있을 때 승인 카드를 준비한다.

**범위 외**: `session-wrapup.ts`의 루프 판정, 종료 코드, 강제 종료 권한과 전송.

## 컨텍스트

`extensions/work-board/hooks/register.js`의 `WRAPUP_PROMPT`는 보드의 "세션 끝내기" 버튼이 입력란에 채운다. `waiting.md`는 채팅에서 요청받았을 때의 코디네이터 절차다. 둘 다 기존 세션 마무리 호출과 대화 후보 기록을 사용하고, 그 직후 Phase 04의 명시 호출을 사용한다.

**요구사항**: REQ4

**근거 문서**: `docs/features/knowledge-bundle-twice/spec.md`, `docs/features/knowledge-bundle-twice/design.md`, `docs/features/knowledge-harvest/spec.md`

## 의도 메모

- 세션 마무리 명령 결과와 지식 준비 결과를 따로 보관한다. 예를 들어 마무리가 `BUSY`로 끝나고 묶음 준비가 실패해도, 강제 종료를 결정하는 절차는 `BUSY` 결과를 기준으로 진행한다.

## 작업 항목

### 1. 두 진입점에서 대화 점검을 이어 간다

- `WRAPUP_PROMPT`와 `waiting.md`에 같은 순서를 둔다. 기존 `orch session wrapup` 결과를 받아 두고 대화에서 빠진 후보를 `orch knowledge add`로 기록하거나 없음으로 남긴다. 바로 `orch knowledge bundle`을 부르고 `KNOWLEDGE-BUNDLE`이 있을 때만 지식 후보 절차에 따라 HTML을 만들고 새 카드 등록 또는 같은 카드 갱신을 한다.
- 후보 없음, 보류만 있음, 내용 변화 없음에는 새 카드 안내를 붙이지 않는다. 실패하면 묶음 준비 또는 카드 등록 이유를 보고한다. 기존 승인 뒤에만 보내는 절차를 링크한다.
- 마무리 스펙과 보드 동작 문서에 이 순서와 실패의 영향을 반영한다. orch와 work-board의 변경 이력 조각을 추가한다. ADR-049는 현재 설계와 함께 참조한다.

### 2. 전후 판정을 비교한다

- `prompts.spec.ts`에서 보드 버튼이 채우는 입력문과 채팅 참조 절차 모두 대화 후보 기록 → 명시 묶음 → 출력이 있을 때 카드 등록 순인지 확인한다. 자동 전송 없이 승인받을 것과 후보 없음, 보류, 실패 분기를 확인한다.
- `session-wrapup.spec.ts`의 루프 판정 테스트를 그대로 돌린다. 인수 검증에서는 같은 마무리 입력으로 준비 성공과 준비 실패를 비교해 기존 상태와 종료 코드를 각각 보존하는지 확인한다.

## 검증

명령이 0으로 끝나고, 두 경로 모두 방금 적은 후보를 처리 순서에 포함해야 한다. 묶음 준비 실패가 루프 판정을 바꾸지 않아야 한다. 누적 검사에서 변경 경로 목록을 읽고 관련 검사와 플러그인 검사를 실행한다.

```bash
node scripts/run-tests.ts extensions/work-board/tests/prompts.spec.ts skills/orch/scripts/session/session-wrapup.spec.ts
node scripts/run-tests.ts --changed --list
node scripts/run-tests.ts --changed
claude plugin test .
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `extensions/work-board/hooks/register.js` | 수정 |
| `extensions/work-board/tests/prompts.spec.ts` | 수정 |
| `extensions/work-board/references/behavior.md` | 수정 |
| `extensions/work-board/changes/session-wrapup-knowledge-bundle.minor.md` | 신규 |
| `skills/orch/references/waiting.md` | 수정 |
| `skills/orch/changes/knowledge-bundle-twice.minor.md` | 신규 |
| `docs/features/knowledge-harvest/spec.md` | 수정 |
| `skills/orch/scripts/session/session-wrapup.spec.ts` | 수정 |
