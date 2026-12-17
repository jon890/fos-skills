# Phase 05. 묶음 운영과 저장 형식 문서 갱신

**Execution profile**: standard

## 목표

같은 날 추가 묶음과 옛 첫 카드의 이어 보내기를 문서에 반영한다.

**범위 외**: 세션 마무리 지침과 도메인 규칙.

## 컨텍스트

앞 단계에서 바꾼 묶음 키, 승인 범위 고정과 중단 복구를 반영한다. 데이터 스키마는 저장 형식을, 운영 절차는 명령 사용법을 소유한다.

**요구사항**: REQ1, REQ2, REQ3

**근거 문서**: `docs/features/knowledge-bundle-twice/spec.md`, `docs/features/knowledge-bundle-twice/design.md`, `docs/adr/049-knowledge-bundle-identity.md`

## 의도 메모

- 현재 규칙은 기능 설계와 ADR-049가 연결한다. 이전 결정의 근거와 실행 결과는 기록으로 남긴다.

## 작업 항목

### 1. 기존 문서의 바뀐 계약 반영

- 기존 후보 스펙과 설계, 데이터 스키마에 묶음 키, 확인본과 등록 및 복구 기록, 아침과 명시 호출의 차이를 반영한다. 전송 재시도와 회신 대기 후보가 새 카드에 들어가는 조건을 현재 정책과 맞춘다.
- 지식 후보 운영 절차와 승인 회신 지침에 같은 카드 교체, 별도 승인, 채팅 승인 버전 전달, 설치본을 함께 갱신할 조건을 적는다. 오버레이 참조의 폴더 자리와 일반 및 공개 요청 마무리 문서의 ID 설명을 갱신한다.

## 검증

기능 문서 계약, 보드 승인 문서 회귀 테스트와 변경 분량의 한국어 검사가 0으로 끝난다.

```bash
node scripts/run-tests.ts skills/orch/tests/structure/docs-contract.spec.ts skills/orch/tests/structure/board-approval-docs.spec.ts
node skills/plan/scripts/check_feature.ts docs/features/knowledge-bundle-twice/spec.md --design docs/features/knowledge-bundle-twice/design.md
node export-only-skills/korean-check/scripts/check.ts --diff origin/main -- docs/data-schema.md docs/features/knowledge-candidates/spec.md docs/features/knowledge-candidates/design.md docs/features/knowledge-harvest/design.md skills/orch/references/knowledge-candidates.md skills/orch/references/overlay.md skills/orch/references/replying.md skills/orch/references/requests.md
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `docs/data-schema.md` | 수정 |
| `docs/features/knowledge-candidates/spec.md` | 수정 |
| `docs/features/knowledge-candidates/design.md` | 수정 |
| `docs/features/knowledge-harvest/design.md` | 수정 |
| `skills/orch/references/knowledge-candidates.md` | 수정 |
| `skills/orch/references/overlay.md` | 수정 |
| `skills/orch/references/replying.md` | 수정 |
| `skills/orch/references/requests.md` | 수정 |
