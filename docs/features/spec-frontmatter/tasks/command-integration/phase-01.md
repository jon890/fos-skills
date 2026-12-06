# Phase 01. 지시서 읽기와 번호 예약 연결

**Execution profile**: standard

## 목표

지시서 읽기와 번호 예약 연결을 적용한다.

**범위 외**: 저장소별 적용과 YAML 의무화.

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3, REQ4, REQ5

**근거 문서**: `docs/features/spec-frontmatter/spec.md`, `docs/features/spec-frontmatter/design.md`

## 작업 항목

### 1. 공용 판독 결과로 브랜치, 보드, 기능 단계, 허락과 머지 보류를 읽는다

### 2. 번호 예약 결과의 YAML 갱신과 재시작 안내를 연결한다

### 3. `spec-frontmatter.spec.ts`에서 잘못된 지시서의 시작과 머지 판정을 검증한다

## 검증

종료 코드 0을 확인한다.

```bash
node --test skills/orch/tests/spec-frontmatter.spec.ts skills/orch/tests/spec-line.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/spec.ts` | 수정 |
| `skills/orch/scripts/lib/spec-frontmatter.ts` | 수정 |
| `skills/orch/scripts/lib/spec-reserve.ts` | 수정 |
| `skills/orch/scripts/lib/auto-merge.ts` | 수정 |
| `skills/orch/scripts/lib/last-pr.ts` | 수정 |
| `skills/orch/scripts/lib/review.ts` | 수정 |
| `skills/orch/scripts/lib/board.ts` | 수정 |
| `skills/orch/scripts/lib/feature-evidence.ts` | 수정 |
| `skills/orch/scripts/core/text.ts` | 수정 |
| `skills/orch/scripts/lib/completion.ts` | 수정 |
| `skills/orch/scripts/loop/steps/board.ts` | 수정 |
| `skills/orch/scripts/cleanup/handoff-cleanup.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/relaunch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.ts` | 수정 |
| `skills/orch/scripts/spec/spec-line.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `skills/orch/tests/spec-frontmatter.spec.ts` | 수정 |
