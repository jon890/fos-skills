# Phase 05. PR 추적과 알림

**Execution profile**: standard

## 목표

루프가 클라우드 작업의 PR 을 찾아 첫 CI 결과를 한 번 알리고, 기한이 지난 작업을 한 번 알린다.

**범위 외**: 머지는 지금처럼 메인이 한다.

## 컨텍스트

- 열린 PR 은 `loop/steps/prs.ts` 가 이미 읽은 목록만 쓴다. GitHub 호출은 기한이 지났을 때만 는다.
- 설정을 꺼도 끝나지 않은 기록이 있으면 추적한다.
- 코드 경로는 따로 적지 않으면 `skills/orch/scripts/` 기준이다.

**요구사항**: REQ4, REQ5, REQ6, REQ7

**근거 문서**: `docs/features/orch/cloud-session-launch/spec.md`, `docs/features/orch/cloud-session-launch/design.md`

## 의도 메모

- 본문 끝에는 클라우드가 붙인 줄이 올 수 있어 표시를 마지막 줄에서만 찾지 않는다.
- 알림을 보내지 못하면 알린 것으로 적지 않는다.

## 작업 항목

### 1. 추적

`loop/steps/cloud.ts` 가 CI 감시 앞에서 PR 을 찾고 뒤에서 알린다. PR 이 가득 차지 않은 열린 목록에서 사라지면 끝난 것으로 본다. 시작과 시작 실패도 여기서 모아 보내, 시작 직후 루프가 죽어도 다음 틱이 알린다. PR 본문에서 실제 모델과 effort 를 읽고 없으면 모름으로 둔다.

### 2. CI 감시

클라우드 PR 의 첫 실패는 `CI-FAILED` 를 보내지 않는다.

### 3. 테스트 `skills/orch/scripts/loop/steps/cloud.spec.ts`

표시로 찾기, 브랜치로 찾기, 첫 실패의 알림 수, 기한 뒤 열린 PR, 틱 사이에 머지된 PR, 첫 CI 알림 전에 닫힌 PR, 실제 모델 기록, 끈 뒤의 추적, GitHub 호출 수를 확인한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/loop/steps/cloud.spec.ts
node scripts/run-tests.ts --tsc-only
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

모두 종료 코드 0 이다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/loop/steps/cloud.ts` | 신규 |
| `skills/orch/scripts/loop/steps/cloud.spec.ts` | 신규 |
| `skills/orch/scripts/loop/steps/ci.ts` | 수정 |
| `skills/orch/scripts/loop/steps/prs.ts` | 수정 |
| `skills/orch/scripts/loop/steps/shared.ts` | 수정 |
| `skills/orch/scripts/loop/steps/context.ts` | 수정 |
| `skills/orch/scripts/loop/orch-loop.ts` | 수정 |
| `skills/orch/scripts/lib/coordinator/notice-digest.ts` | 수정 |
| `skills/orch/scripts/lib/help/notices.ts` | 수정 |
