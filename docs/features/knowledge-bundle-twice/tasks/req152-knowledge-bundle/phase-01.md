# Phase 01. 묶음 키와 전송 형식 읽기

**Execution profile**: deep

## 목표

날짜 전용 기록과 추가 묶음 기록을 함께 읽고, 보내는 쪽과 받는 쪽이 같은 묶음을 가리키도록 한다.

**범위 외**: 추가 카드 생성, 승인 확인본의 쓰기, 세션 마무리.

## 컨텍스트

`readKnowledgeState`는 날짜 정규식에 맞는 `days` 항목만 읽는다. `bundleDue`와 함께 파일 접근만 하는 경계를 유지한다. 일반 요청의 완료 점검과 공개 요청의 등록 분기는 각각 `isKnowledgeDelivery`와 `isPublicDelivery`를 쓴다. 공개 수신의 `receiveAll`은 이미 `payload.bundle`로 송신 고정본을 읽고, `registerRequest`는 송신 저장소와 그 값으로 원고를 나눈다.

**요구사항**: REQ1, REQ3

**근거 문서**: `docs/features/knowledge-bundle-twice/spec.md`, `docs/features/knowledge-bundle-twice/design.md`, `docs/adr/049-knowledge-bundle-identity.md`

## 의도 메모

- 카드의 승인 버전은 보드 전체에서 증가한다. 묶음 순번과 따로 읽는다.
- `isDate`로 읽는 공개 문서의 확인 날짜는 날짜 전용이다. 묶음 키를 따로 검증한다.

## 작업 항목

### 1. 공용 키와 전송 형식

- `core/knowledge-bundle-key.ts`에 날짜 전용 키와 정규 형태의 `-2` 이상 키를 읽는 순수 함수를 둔다. 첫 키의 순번은 1로 해석한다. `-1`, 앞에 0이 붙은 순번, 안전 정수 범위 밖의 순번, 뒤 문자가 붙은 키는 거절한다. 날짜 정책은 현재 날짜 키 형식을 따른다.
- `readKnowledgeState`가 같은 날의 기본 키와 추가 키를 모두 채우도록 바꾼다. 기존 `approved`, `delivery`, `run`, 공개 고정본 검증과 깨진 JSON의 실패는 유지한다.
- `knowledgeDeliveryId`와 `publicDeliveryId`는 묶음 키 뒤에 승인 버전 또는 `chat`을 붙인다. 두 판정 함수가 맨 끝을 승인 버전으로 읽고 그 앞을 묶음 키로 검사한다. 기존 전송 ID는 그대로 인식한다.
- 공개 `readPayload`에서 묶음 키를 확인하고 그 키와 전송 ID의 묶음이 같은지 검증한다. `receiveAll`의 전체 키 전달과 `registerRequest`의 저장소와 묶음별 분리를 기존 경로로 검증한다. 송신 고정본 조회나 수신 원고에서 날짜만 남기는 변환은 두지 않는다.

### 2. 호환과 분류 테스트

`knowledge-harvest.spec.ts`와 `knowledge-public.spec.ts`에서 전송 형식과 공개 데이터 검증을 확인한다. `knowledge-bundle.spec.ts`는 기존, 추가 키를 읽고, `knowledge-public-review.spec.ts`와 `knowledge-public-store.spec.ts`는 수신 고정본 대조와 원고 분리를 확인한다. `request.spec.ts`에서 일반 요청 완료 분기와 공개 요청 분기를 실행한다.

- 기존 형식과 추가 형식의 일반, 공개 ID, 숫자 승인과 채팅 승인, 잘못된 꼬리를 본다. 일반 요청은 두 형식 모두 지식 점검 없이 닫히고, 공개 요청은 두 형식 모두 공개 처리 경로로 분류된다.
- 날짜 전용과 추가 키가 섞인 진행 표시를 읽어 기존 승인, 요청 번호, Run, 고정본이 유지되는지 확인한다. 공개 수신에서 같은 송신 저장소의 날짜 전용 키와 추가 키가 각자의 고정본, 원고, 요청 번호를 가지며, 다른 묶음의 전송 ID나 고정본은 거절되는지 확인한다.

## 검증

아래 명령이 모두 0으로 끝나야 한다. 날짜 전용과 추가 키가 함께 보존되고, 공개 수신이 날짜만 같은 다른 묶음의 고정본을 승인하지 않아야 한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/core/knowledge-harvest.spec.ts skills/orch/scripts/core/knowledge-public.spec.ts skills/orch/scripts/lib/records/knowledge-bundle.spec.ts skills/orch/scripts/lib/records/knowledge-public-review.spec.ts skills/orch/scripts/lib/records/knowledge-public-store.spec.ts skills/orch/scripts/request/request.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/core/knowledge-bundle-key.ts` | 신규 |
| `skills/orch/scripts/core/knowledge-harvest.ts` | 수정 |
| `skills/orch/scripts/core/knowledge-public.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-due.ts` | 수정 |
| `skills/orch/scripts/core/knowledge-harvest.spec.ts` | 수정 |
| `skills/orch/scripts/core/knowledge-public.spec.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-bundle.spec.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-public-review.spec.ts` | 수정 |
| `skills/orch/scripts/lib/records/knowledge-public-store.spec.ts` | 수정 |
| `skills/orch/scripts/request/request.spec.ts` | 수정 |
