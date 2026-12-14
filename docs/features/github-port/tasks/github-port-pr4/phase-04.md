# Phase 04. 이슈와 분배 테스트를 메모리 모델로

**Execution profile**: standard

## 목표

이슈, 맡음, 인계, 분배 테스트가 대역 gh(`claims-fake-gh.ts`) 대신 메모리 모델로 돈다. import 하자마자 도는 스크립트의 메모리 모델 실행기 두 개를 하나로 합친다.

**범위 외**: 머지 큐 테스트와 고정 입력 기록의 실행 파일 갈래(phase 5).

## 컨텍스트

**요구사항**: REQ5

**근거 문서**: `docs/features/github-port/design.md` 의 "테스트 옮기기"

- 테스트는 두 맥이 같은 상태 파일을 함께 쓰고, 명령은 자식 프로세스로 띄운다. 그래서 메모리 모델이 상태 파일을 호출마다 읽고 쓴다(`tests/fixtures/board-github.ts` 와 같은 방식). 상태 꼴과 호출 기록 줄(`<로그인>: <gh 인자>`)은 옛 대역 gh 와 같게 둬 테스트 단언을 그대로 쓴다.
- 실행기는 `tests/fixtures/board-script-memory-main.ts`, `toplevel-memory-main.ts` 를 합친 `memory-main.ts` 하나다. `main` 을 내보내면 부르고 아니면 import 로 돈다. 자식 orch 스크립트도 같은 실행기로 다시 띄운다.

## 작업 항목

### 1. `tests/fixtures/issues-github.ts`(신규), `tests/fixtures/memory-main.ts`(신규, 두 실행기를 합친다)

### 2. 도우미 바꾸기

`tests/helpers/issues-fixture.ts`, `distribute-tick-world.ts`, `handoff-world.ts`, `claims-fake-gh.ts` 를 쓰던 spec 의 띄우기를 실행기로 바꾼다.

### 3. PR3 이 남긴 곳

`orch-loop-self-update.spec.ts`, `board-auto-check.spec.ts` 의 진입점 사례를 확인하고, 옮길 수 없으면 까닭을 PR 본문에 적는다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/board/issues.spec.ts skills/orch/scripts/lib/board/issues-sync.spec.ts skills/orch/scripts/lib/board/issues-command.spec.ts skills/orch/scripts/lib/board/distribute-issue.spec.ts skills/orch/scripts/lib/board/launch-issue.spec.ts
node scripts/run-tests.ts skills/orch/scripts/lib/distribution/claims.spec.ts skills/orch/scripts/lib/distribution/claims-start.spec.ts skills/orch/scripts/board/handoff-distribution.spec.ts skills/orch/scripts/board/handoff-transfer.spec.ts skills/orch/scripts/worker/launch-worker-checks.spec.ts
node scripts/run-tests.ts skills/orch/scripts/lib/distribution/distribute-tick.spec.ts skills/orch/scripts/lib/distribution/distribute-tick-blocked.spec.ts skills/orch/scripts/lib/distribution/distribute-tick-resend.spec.ts skills/orch/scripts/lib/distribution/distribute-tick-receive.spec.ts skills/orch/scripts/lib/distribution/distribute-tick-config.spec.ts
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/tests/fixtures/issues-github.ts` | 신규 |
| `skills/orch/tests/fixtures/memory-main.ts` | 신규 |
| `skills/orch/tests/fixtures/board-script-memory-main.ts` | 삭제 |
| `skills/orch/tests/fixtures/toplevel-memory-main.ts` | 삭제 |
| `skills/orch/tests/helpers/issues-fixture.ts` | 수정 |
| `skills/orch/tests/helpers/distribute-tick-world.ts` | 수정 |
| `skills/orch/tests/helpers/handoff-world.ts` | 수정 |
| `skills/orch/scripts/board/issues.spec.ts` | 수정 |
| `skills/orch/scripts/lib/board/issues-sync.spec.ts` | 수정 |
| `skills/orch/scripts/lib/board/distribute-issue.spec.ts` | 수정 |
| `skills/orch/scripts/lib/board/launch-issue.spec.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/claims.spec.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/claims-start.spec.ts` | 수정 |
| `skills/orch/scripts/board/handoff-distribution.spec.ts` | 수정 |
| `skills/orch/scripts/board/handoff-transfer.spec.ts` | 수정 |
| `skills/orch/scripts/worker/launch-worker-checks.spec.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/distribute-tick-blocked.spec.ts` | 수정 |
| `skills/orch/scripts/lib/distribution/distribute-tick-resend.spec.ts` | 수정 |
