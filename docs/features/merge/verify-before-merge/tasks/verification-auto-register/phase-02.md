# Phase 02. 지시서 칸과 띄우기의 등록

**Execution profile**: deep

## 목표

`merge.verification` 칸이 있는 구현 지시서와 검증 지시서를 띄우면 대기열에 넣기 전에 검증을 등록하고, 검증 worker 가 뜨면 담당자로 적는다.

**범위 외**: 이어하기, 후속 지시, 메인 교체(phase 03), 루프의 보충(phase 05).

## 컨텍스트

`worker/launch-worker.ts` 는 `deferLaunch` 와 `admitLaunch` 두 곳에서 대기열에 넣는다. 두 함수는 `REPLAY_ID` 환경 변수를 지우므로 등록 번호는 그 전에 정한다.
`--preflight` 는 등록하지 않는다. `lib/launch/launched.ts` 의 `readLaunch` 는 아는 칸만 돌려준다.
`reviewPrOfSpec` 은 review 와 verify 지시서의 번호를 모두 돌려준다. 검증 지시서인지는 `workerRoleOf` 로 정한다.

**요구사항**: REQ1, REQ10

**근거 문서**: `docs/features/merge/verify-before-merge/spec.md`, `docs/features/merge/verify-before-merge/design.md` 의 "지시서 칸", "띄우기 도중의 실패"

## 의도 메모

- 등록 번호는 대기열 재실행이면 항목의 번호(없는 옛 항목은 항목 id), 같은 지시서가 대기열에 있으면 그 항목의 번호, 아니면 새 번호다. 옛 항목을 다시 실행해도 검증이 늘지 않는다.
- 같은 지시서의 대기 항목은 `outcome` 이 없는 것만 본다. 실패한 항목 뒤에 다시 띄운 것은 새 검증이다.
- 등록은 이 맥에서 띄울 때와 다른 실행 환경에 띄울 때 모두 한다.
- 닫혔거나 머지된 PR 의 검증 지시서는 등록 없이 띄운다. 마지막 PR 뒤의 기능 검증이 이 경로다.
- 지시서 경로는 띄우기와 루프가 모두 `realPath` 로 적는다.
- 지시서 칸이 없고 검증 지시서도 아니면 GitHub 와 파일을 더 읽지 않는다.
- 등록에 실패하면 띄우지 않는다. 담당자 기록에 실패하면 경고만 내고 루프가 채운다.

## 작업 항목

### 1. `lib/launch/launch-queue.ts` 와 `lib/launch/launched.ts` 의 등록 번호

선택 칸 `verification` 을 더한다. 칸이 없는 옛 항목과 옛 기록은 그대로 읽는다.

### 2. `worker/launch-worker.ts` 의 등록과 담당자 기록

거부 검사를 마친 뒤 `deferLaunch` 와 `admitLaunch` 앞에서 등록하고, `recordLaunch` 뒤에 담당자를 적는다.

### 3. 틀과 도움말

`spec-verify.md` 의 할 일에 `orch verification result` 를, `spec-work.md` 의 머리 설명에 `merge.verification` 을 적는다. `lib/help/verification.ts` 의 안내를 자동 등록에 맞춘다.

### 4. `worker/launch-worker-verification.spec.ts` 와 스키마 테스트

지시서 칸만 있는 경우, 검증 지시서만 있는 경우(PR 번호, 브랜치), 리뷰 지시서, 표시 없는 지시서, 구현 지시서의 재실행, 대기열 재실행, 등록 번호 없는 옛 항목, 실패한 항목 뒤의 다시 띄우기, 머지된 PR, `--preflight`, 등록 실패를 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/worker/launch-worker-verification.spec.ts skills/orch/scripts/lib/spec/spec-frontmatter.spec.ts skills/orch/scripts/worker/launch-worker-launch.spec.ts
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/launch/launch-queue.ts` | 수정 |
| `skills/orch/scripts/lib/launch/launched.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-verification.spec.ts` | 신규 |
| `skills/orch/scripts/lib/help/verification.ts` | 수정 |
| `skills/orch/templates/spec-verify.md` | 수정 |
| `skills/orch/templates/spec-work.md` | 수정 |
