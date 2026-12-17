# Phase 04. 승인된 묶음 보내기와 복구

**Execution profile**: deep

## 목표

첫 묶음과 추가 묶음의 승인을 분리해 각각 보내고 중단된 전송을 복구한다.

**범위 외**: 세션 마무리 순서와 운영 문서.

## 컨텍스트

Phase 03에서 저장한 묶음 확인본과 카드 버전을 이어 쓴다. `sendBundle`은 `boardApproval`과 `splitExtra`를 쓰고, 수신 기록은 `orchRequest`로 보낸다.

**요구사항**: REQ1, REQ2, REQ3

**근거 문서**: `docs/features/knowledge-bundle-twice/spec.md`, `docs/features/knowledge-bundle-twice/design.md`, `docs/adr/049-knowledge-bundle-identity.md`

## 의도 메모

- 승인 신호 조회와 요청 전송은 지식 잠금 밖에서 한다. 기존 `KNOWLEDGE-NO-MAIN`, `KNOWLEDGE-SELF`, `--direct`, 공개 층 혼합 거절의 동작을 확인한다.

## 작업 항목

### 1. 승인 범위 고정과 복구

- `sendBundle`, `prepareSelfBody`, `selfFactCount`는 묶음 키로 파일과 후보 수를 읽는다. 보드 승인에서 카드 ID, 버전, HTML 해시를 대조해 확인본을 선택하고, 채팅 승인에서는 `--chat --version V`로 사용자가 본 등록 카드 버전을 전달한다. ID와 버전이 최신 등록 카드의 해시 연결과 일치할 때 그 확인본을 고정한다. 보는 동안 교체됐으면 이유를 알리고 다시 확인받는다. `--chat`만 준 호출은 연결 기록 없는 옛 날짜 키에서 기존 방식으로 처리한다. 채팅 승인을 기록한 다음 카드를 닫고, 중단 뒤에는 같은 승인을 이어 간다. 전송 ID는 계속 `chat`으로 끝난다. 새 버전을 등록하지 않은 확인본은 기존 카드 승인에 끼워 넣지 않는다. 연결 기록 없는 옛 날짜 키는 기존 카드와 저장된 후보 수로 이어 간다.
- 카드 승인 소비 전에 비동기 조회와 분리된 지식 잠금에서 소비할 버전과 확인본을 기록한다. 소비 직후 중단되면 같은 ID와 버전의 `used`에 적힌 HTML 해시가 저장한 값과 같을 때 이어 간다. 미리보기가 정리된 뒤에는 진행 표시의 확인 범위로 승인 본문을 재구성한다. 거절 시 전송 시작 기록을 남기지 않는다. 승인과 선별이 고정된 뒤 요청을 보낸다. 새 사실은 기존 `splitExtra`로 분리한다.
- 일반, 공개 전송은 선택한 묶음 키와 승인 버전에 따른 전송 ID, 최초 Run, 목적지와 승인 범위를 재사용한다. 공개 데이터의 `bundle`에 전체 키를 넣는다. 요청 번호를 저장한 뒤 후보 상태 쓰기가 끊기면 기존 번호로 상태를 마저 맞춘다.
- `syncReplies`는 묶음, 후보, 요청 번호를 함께 확인한다. 조회 결과는 요청 번호만으로 합치지 않고 목적지, Run, 전송 ID를 포함한 작업에 붙인다. 다음 날 묶을 수 있게 돌아온 실패 회신과 아직 전송을 재시도 중인 후보를 구분한다.

### 2. 명시 호출 활성화와 종단 테스트

- `knowledge-candidates.ts`의 bundle을 명시 준비 모드에 연결하고, 도움말에 묶음 키와 채팅 승인 버전 전달을 적는다. `knowledge-candidates.spec.ts`에서 CLI 진입과 첫 카드 및 추가 카드의 출력 형식을 확인한다.
- `knowledge-send.spec.ts`에서 첫 승인 재사용과 교체 전 채팅 승인을 거절하고, 승인 소비 직후와 요청 번호 저장 직후의 중단을 복구한다. `knowledge-public-flow.spec.ts`에서 추가 묶음 재시도와 수신 원고 분리를 확인한다.
- `knowledge-bundle-acceptance.spec.ts`에서 인수 계획의 임시 저장소 흐름을 실행한다. 아침 처리, 실제 렌더러, 보드 등록과 확인, 실제 요청 기록 진입점을 연결한다.

## 검증

명령이 0으로 끝나고, 승인된 확인본 밖의 사실은 요청에 없어야 한다. 잘못된 승인으로 수신 기록이 생기지 않고 재시도는 같은 요청 번호를 돌려줘야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/records/knowledge-send.spec.ts skills/orch/scripts/lib/records/knowledge-public-flow.spec.ts skills/orch/scripts/knowledge/knowledge-candidates.spec.ts skills/orch/scripts/lib/records/knowledge-bundle-acceptance.spec.ts skills/orch/scripts/board/board-approval.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/records/knowledge.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-state.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-due.ts` | 수정 |
| `skills/orch/scripts/knowledge/knowledge-candidates.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-send.spec.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-public-flow.spec.ts` | 수정 |
| `skills/orch/scripts/knowledge/knowledge-candidates.spec.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-bundle-acceptance.spec.ts` | 신규 |
| `skills/orch/scripts/board/board-approval.spec.ts` | 수정 |
