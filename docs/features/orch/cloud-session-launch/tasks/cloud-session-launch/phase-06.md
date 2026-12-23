# Phase 06. 보이는 곳, 인계와 정리, 문서

**Execution profile**: standard

## 목표

상태 명령, 목록 명령, 보드 창에 도는 클라우드 작업을 보이고, 인계와 정리가 그 작업을 건드리지 않게 한다. 설계와 데이터 문서를 맞춘다.

**범위 외**: 저장소와 머신 설정을 켜는 일과 실제 세션을 쓰는 확인은 머지 뒤 메인이 한다.

## 컨텍스트

- 보드 창은 `extensions/work-board/bin/merge-queue.ts` 처럼 읽기 명령을 불러 그린다. 보드 파일에는 세션 주소를 쓰지 않는다.
- 명령은 `lib/commands.ts` 의 표와 `lib/help/worker.ts` 에 등록한다.
- 코드 경로는 따로 적지 않으면 `skills/orch/scripts/` 기준이다.

**요구사항**: REQ4, REQ6

**근거 문서**: `docs/features/orch/cloud-session-launch/spec.md`, `docs/features/orch/cloud-session-launch/design.md`

## 의도 메모

- 실측 결과로 설계의 실측 줄을 바꾼다. 계정 메일, 계정 폴더 경로, 세션 주소는 적지 않는다.

## 작업 항목

### 1. 명령과 상태

`orch worker cloud-list`, `cloud-done --id`, `cloud-setup` 을 더하고 `orch status` 에 도는 작업을 보인다.

### 2. 보드, 움직임, 인계, 정리

보드 창에 시작 시각과 세션 주소를 보인다. 도는 작업의 항목은 멈춤으로 알리지 않고 다른 맥에 넘기지 못하며, 정리가 지시서를 치우지 않는다.

### 3. 문서

설계의 실측 줄, `docs/data-schema.md`, 변경 조각을 쓴다.

### 4. 테스트 `skills/orch/scripts/worker/cloud.spec.ts`

출력, 거절, 보존을 확인하고 하위 명령마다 진입점 확인을 둔다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/worker/cloud.spec.ts
node scripts/run-tests.ts --tsc-only
npx -y oxlint@1.97.0 --deny-warnings
npx -y oxfmt@0.82.0 --check
```

모두 종료 코드 0 이다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/worker/cloud.ts` | 신규 |
| `skills/orch/scripts/worker/cloud.spec.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/scripts/lib/help/worker.ts` | 수정 |
| `skills/orch/scripts/status/orch-status.ts` | 수정 |
| `skills/orch/scripts/lib/advance/movement.ts` | 수정 |
| `skills/orch/scripts/board/board-handoff.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/specs.ts` | 수정 |
| `extensions/work-board/bin/cloud-sessions.ts` | 신규 |
| `extensions/work-board/hooks/register.js` | 수정 |
| `extensions/work-board/README.md` | 수정 |
| `docs/data-schema.md` | 수정 |
| `docs/features/orch/cloud-session-launch/design.md` | 수정 |
| `skills/orch/changes/cloud-session-launch.minor.md` | 신규 |
