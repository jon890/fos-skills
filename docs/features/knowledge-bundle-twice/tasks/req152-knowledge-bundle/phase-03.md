# Phase 03. 카드 버전과 확인본 연결

**Execution profile**: deep

## 목표

등록할 HTML을 최신 묶음 본문과 대조하고 등록한 버전을 확인본과 연결한다.

**범위 외**: 전송에서 승인 소비, 명시 묶음 CLI 활성화, 세션 마무리.

## 컨텍스트

`knowledge.ts`가 `boardApproval`을 호출한다. GitHub 미리보기 생성기는 `template.html`의 `script#src[type="text/markdown"]`에 원본 Markdown을 넣는다. `updateApprovals` 콜백은 승인 파일 잠금 안에서 실행된다.

**요구사항**: REQ2, REQ3

**근거 문서**: `docs/features/knowledge-bundle-twice/spec.md`, `docs/features/knowledge-bundle-twice/design.md`, `docs/adr/049-knowledge-bundle-identity.md`

## 의도 메모

- 모듈을 공유해 순환 참조를 막는다. 두 파일을 함께 다룰 때 지식 잠금을 먼저 잡고 승인 파일 잠금을 잡는다.

## 작업 항목

### 1. 상태 쓰기와 카드 연결

- `lib/records/knowledge-state.ts`에 기존 지식 잠금, 묶음 카드 ID와 경로, 진행 표시 쓰기를 옮긴다. `knowledge.ts`와 `board-approval.ts`가 공유하고, 기존 호출자가 가져오는 공개 함수는 유지한다. 공유 모듈은 두 명령을 가져오지 않는다. `knowledge-due.ts`는 파일 전용 읽기 경계를 유지한다.
- 보드 add는 코디네이터 판정과 HTML 읽기를 마친 뒤 지식 잠금을 얻고, 그 안에서 `updateApprovals`를 부른다. 갱신 콜백은 이미 잡은 지식 잠금으로 상태를 쓰며 지식 잠금을 다시 얻지 않는다.
- 묶음 본문과 후보별 사실 줄 수를 하나의 변경 불가 확인본으로 묶어 미리보기 하위에 저장한다. 파일을 먼저 저장하고 진행 표시에서 가리킨다. 후보별 사실 줄 수와 본문 해시도 진행 표시에 보관한다. 사용한 카드의 미리보기가 정리된 뒤에는 저장한 승인 해시와 후보 범위를 복구에 쓴다. 후보와 사실이 같으면 기존 확인본을 쓰고 카드 버전도 유지한다.
- `board-approval.ts`의 지식 카드 add 경로에서 입력 HTML의 Markdown 원문을 현재 확인본과 대조한다. 지식 잠금에서 현재 확인본과 최신 카드 상태를 다시 읽어, 뒤처진 HTML과 승인된 버전의 교체를 막고 같은 확인본의 이중 등록은 기존 버전을 돌려준다. 변경된 열린 카드는 `--replace`로 갱신한다. 일반 승인 카드는 기존 경로를 유지한다.
- 버전과 확인본 참조, 등록할 HTML 해시를 연결한다. 승인 파일의 갱신 콜백에서 새 버전이 정해지면 지식 진행 표시에 카드 ID, 버전, 해시와 확인본 참조를 먼저 쓴다. 승인 파일 쓰기 전에 끊긴 연결은 승인 파일이 증명할 때만 유효하다. 승인 쓰기 뒤 재호출은 최신 카드와 저장된 해시가 일치하면 같은 버전을 돌려준다. 해시, 버전, 확인본의 대응을 확인할 수 없으면 보내기를 멈추고 다시 렌더링할 이유를 알린다.

### 2. 경쟁과 중단 테스트

- `board-approval.spec.ts`에서 늦게 도착한 HTML, 같은 확인본 재등록, 이미 승인된 카드 교체, 승인 파일 쓰기 직전 중단과 쓰기 뒤 재호출을 확인한다. 기존 날짜 전용 카드와 일반 카드의 동작도 확인한다.
- `knowledge-bundle.spec.ts`에서 본문과 사실 줄 수가 연결되고 최신 확인본으로 갱신한 뒤에도 이전 버전이 가리키는 값이 변하지 않는지 확인한다.

## 검증

명령이 0으로 끝나고, 늦은 HTML은 반영되지 않아야 한다. 같은 확인본의 버전은 유지되고 저장이 끊겨도 미등록 버전은 연결로 인정되지 않아야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/records/knowledge-bundle.spec.ts skills/orch/scripts/board/board-approval.spec.ts skills/orch/scripts/lib/coordinator/captured-call.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/records/knowledge-state.ts` | 신규 |
| `skills/orch/scripts/lib/records/knowledge.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-due.ts` | 수정 |
| `skills/orch/scripts/board/board-approval.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-bundle.spec.ts` | 수정 |
| `skills/orch/scripts/board/board-approval.spec.ts` | 수정 |
