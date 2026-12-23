# Phase 03. 이어하기, 후속 지시, 메인 교체의 담당자 교체

**Execution profile**: deep

## 목표

검증 worker 의 dispatch 가 바뀌는 경로마다 새 dispatch 를 담당자로 적어, 새 담당자의 결과를 받는다.

**범위 외**: 루프가 빠진 담당자를 채우는 일(phase 05).

## 컨텍스트

`worker/resume-worker.ts` 와 `loop/takeover.ts` 는 `recordLaunch` 로 새 dispatch 를 기록한다. 그 뒤에 `moveAssignee` 를 부른다.
`worker/send-to-worker.ts` 는 끝난 dispatch 에 `--spec` 을 보낸다. 보내기 전에 검증을 등록하고, 답이 `delivered` 면 원래 dispatch 를, 새 dispatch 가 생기면 그것을 담당자로 적는다.
전송이 거절되면 같은 지시서를 `launch-worker` 로 다시 띄운다. 그때 등록을 한 번 더 하면 검증이 둘이 된다.

**요구사항**: REQ1

**근거 문서**: `docs/features/merge/verify-before-merge/spec.md`, `docs/features/merge/verify-before-merge/design.md` 의 "담당자가 바뀌는 경로"

## 의도 메모

- 전송 거절 뒤의 `launch-worker` 는 대기 상태인 검증에 묶이므로 새 검증을 열지 않는다. 따로 번호를 넘기지 않는다.
- 이어하기와 메인 교체는 새 기록에 `verification` 으로 앞 기록의 번호를, 없으면 앞 dispatch 를 적는다. 통과한 뒤 이어하기한 worker 를 루프가 새 검증으로 등록하지 않게 한다.
- 짧은 메시지가 새 dispatch 를 만들면 진행 중인 검증의 담당자만 바꾼다. 끝난 검증은 바꾸지 않는다.
- 담당자 교체 실패는 worker 를 되돌리지 않는다. 경고를 내고 루프가 채운다.

## 작업 항목

### 1. `worker/resume-worker.ts`, `loop/takeover.ts`

새 dispatch 를 기록한 뒤 `moveAssignee` 를 부른다.

### 2. `worker/send-to-worker.ts`

검증 지시서일 때만 보내기 전에 등록한다. 등록하지 못하면 보내지 않는다. 짧은 메시지는 새 검증을 열지 않고, 새 dispatch 가 생겼을 때만 진행 중인 검증의 담당자를 바꾼다.

### 3. `resume-worker.spec.ts`, `send-to-worker.spec.ts`, `takeover.spec.ts`

설계 "담당자가 바뀌는 경로" 표의 칸을 세 스크립트의 테스트에서 확인한다. 통과, 실패, 취소 뒤의 이어하기도 본다. 실패 경로는 등록 실패 때 전송하지 않는 것이다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/worker/resume-worker.spec.ts skills/orch/scripts/worker/send-to-worker.spec.ts skills/orch/scripts/loop/takeover.spec.ts
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/worker/resume-worker.ts` | 수정 |
| `skills/orch/scripts/worker/resume-worker.spec.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.spec.ts` | 수정 |
| `skills/orch/scripts/loop/takeover.ts` | 수정 |
| `skills/orch/scripts/loop/takeover.spec.ts` | 수정 |
| `skills/orch/scripts/lib/verification/register.ts` | 수정 |
