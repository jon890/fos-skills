# Phase 04. 띄우기와 후속 지시

**Execution profile**: deep

## 목표

모든 에이전트가 워크트리의 합친 문서를 읽고, 정리하지 않은 저장소에서는 아무것도 바꾸지 않고 멈춘다.

**범위 외**: 문서 정리.

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ4

**근거 문서**: `docs/features/common-rules-from-skill/spec.md`, `docs/features/common-rules-from-skill/design.md`

- 띄우기는 `worker/launch-worker.ts` 의 `executeMain` 이다. 판정은 `lintGate` 의 대기 등록, `--preflight` 통과, `prepareIssue` 보다 앞에 둔다.
- 지시서 복사는 `lib/launch/worker-spec-copy.ts` 의 `copyWorkerSpec` 이고 지금은 Claude 에만 부른다.
- 원격 확인은 `remoteOrchProbe` 의 터미널을 쓴다.
- 후속 지시는 `worker/send-to-worker.ts` 의 `send` 다.

## 의도 메모

- 합친 문서를 쓰지 못하면 띄우지 않는다. 원본 경로로 돌리던 대체 경로를 없앤다.
- 살아 있는 worker 의 문서는 다시 쓰지 않는다. `--terminal` 로 이어 쓰는 띄우기도 새 문서를 만들지 않는다.

## 작업 항목

### 1. `worker-spec-copy.ts` 가 합친 본문을 `.orch/worker-specs/spec-common.md` 에 쓰고 지시서의 `common` 과 본문 경로를 바꾼다

### 2. `launch-worker.ts` 가 상태를 보고 합친 뒤 모든 에이전트에 복사한 지시서를 준다

시작 메시지에 합친 문서 경로를 적는다. 원격이면 에이전트와 관계없이 두 파일의 해시를 비교하고, 다르거나 확인하지 못하면 멈춘다. `orch` 와 `node` 확인의 `unknown` 은 지금처럼 경고다.

### 3. `send-to-worker.ts` 가 처음 받은 문서를 네 자리에서 순서대로 찾는다

찾기 함수는 `worker-spec-copy.ts` 에 두고, `--terminal` 로 이어 쓰는 `launch-worker.ts` 도 같은 함수를 부른다.

터미널을 닫고 새로 띄우기 전에 막힐 저장소인지 먼저 본다.

### 4. 테스트 `skills/orch/scripts/worker/launch-common.spec.ts`, `skills/orch/scripts/worker/send-to-worker.spec.ts`

Claude, Codex, Grok 의 지시문, 틀을 바꿔 두 번 띄운 결과, 정리하지 않은 저장소에서 바뀐 것이 없음, 없는 `common` 경로, 원격 해시 세 경우, 후속 지시의 우선순위와 기존 터미널 보존을 본다.
다시 띄우기가 막혔을 때 옛 worker 와 터미널이 그대로인지, 본문에 공통 지시서 경로가 없는 옛 형식 지시서와 인계받은 지시서도 합친 문서를 가리키는지 본다.

## 검증

```bash
node --test skills/orch/scripts/lib/launch/worker-spec-copy.spec.ts skills/orch/scripts/worker/launch-common.spec.ts skills/orch/scripts/worker/launch-worker.spec.ts skills/orch/scripts/worker/launch-worker-launch.spec.ts skills/orch/scripts/worker/launch-worker-checks.spec.ts skills/orch/scripts/worker/send-to-worker.spec.ts skills/orch/scripts/worker/relaunch-worker.spec.ts skills/orch/scripts/worker/launch-worker-board.spec.ts skills/orch/scripts/worker/launch-worker-review.spec.ts skills/orch/scripts/worker/continue-worker.spec.ts skills/orch/scripts/queue/notify-conflicts.spec.ts skills/orch/scripts/lib/launch/fb-codex-ssh.spec.ts skills/orch/tests/cli/worker-doctor-run.spec.ts skills/orch/scripts/lib/spec/spec.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/launch/worker-spec-copy.ts` | 수정 |
| `skills/orch/scripts/lib/launch/worker-spec-copy.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker.ts` | 수정 |
| `skills/orch/scripts/worker/launch-common.spec.ts` | 신규 |
| `skills/orch/scripts/worker/launch-worker.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-launch.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-checks.spec.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.ts` | 수정 |
| `skills/orch/scripts/worker/send-to-worker.spec.ts` | 수정 |
| `skills/orch/scripts/worker/relaunch-worker.spec.ts` | 수정 |
| `skills/orch/tests/helpers/launch-worker-world.ts` | 수정 |
| `skills/orch/scripts/worker/continue-worker.spec.ts` | 수정 |
| `skills/orch/scripts/queue/notify-conflicts.spec.ts` | 수정 |
| `skills/orch/scripts/lib/launch/fb-codex-ssh.spec.ts` | 수정 |
| `skills/orch/scripts/lib/spec/spec.spec.ts` | 수정 |
