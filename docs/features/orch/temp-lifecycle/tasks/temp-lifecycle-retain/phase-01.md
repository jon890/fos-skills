# Phase 01. 반납과 보존 판정

**Execution profile**: deep

## 목표

발급한 폴더의 마지막 사용과 자료 보존 여부를 확인한다.

**범위 외**: 삭제와 운영 연결

## 컨텍스트

issueTemp의 등록부 잠금과 실물 대조를 쓴다.

**요구사항**: REQ2, REQ3, REQ4

**근거 문서**: `docs/features/orch/temp-lifecycle/spec.md`, `docs/features/orch/temp-lifecycle/design.md`

## 의도 메모

기존 발급은 사용 중으로 본다. 시각으로 종료를 추측하지 않는다.

## 작업 항목

### 1. 사용 기록과 관측
등록부에 사용 번호와 세션, 예약 및 세대를 기록한다. 세션별 자식 종료를 확인하고 재사용하면 이전 판정을 무효화한다. 반납 뒤 기존 발급 재요청을 거절한다. 등록부 문서도 맞춘다.
### 2. 내용 검사와 `skills/orch/scripts/lib/cleanup/temp-git.spec.ts` 테스트
관리자가 읽은 목록과 실제 파일, 외부 보관본 및 전달 버전을 대조한다. Git 전체 객체와 지속 참조를 대조한다. 격리 대역으로 정상 반납과 보호 사례를 검증한다.

## 검증

```bash
node scripts/run-tests.ts --changed
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/temp-lifecycle-retain.minor.md` | 신규 |
| `skills/orch/scripts/core/temp-lifecycle.ts` | 수정 |
| `skills/orch/scripts/core/temp-lifecycle.spec.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/temp-lifecycle.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/temp-lifecycle.schema.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/temp-content.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/temp-git.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/issue-temp.spec.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/temp-git.spec.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/temp-identity.ts` | 수정 |
