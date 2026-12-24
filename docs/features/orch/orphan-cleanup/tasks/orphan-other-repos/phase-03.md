# Phase 03. 저장소를 차례로 도는 루프 단계와 문서

**Execution profile**: deep

## 목표

머신 잠금을 잡은 루프 하나가 루프 없는 저장소를 30분에 한 번씩 오래 못 본 순서로 판정하게 한다.

**범위 외**: 삭제와 삭제 기한.

## 컨텍스트

정리 단계 `loop/steps/cleanup.ts` 뒤에 새 단계를 둔다. 단계 파일마다 함수 하나를 tick 이 부르고 `orch-loop.ts` 머리 주석의 순서와 맞아야 한다(`skills/orch/tests/structure/loop-steps.spec.ts`).

**요구사항**: REQ8

**근거 문서**: `docs/features/orch/orphan-cleanup/design.md` 의 "호출 수와 틱 시간", "한 루프만 맡는 방법"

## 의도 메모

- 시각은 자식을 띄우기 전에 적는다. 늘 실패하는 저장소가 다른 저장소를 막지 않게 한다.
- `gh` 연결 실패 표시를 호스트마다 따로 둔다. 지금 틱의 표시를 그대로 넘기면 한 호스트의 실패가 다른 호스트를 막는다.

## 작업 항목

### 1. 대상 저장소와 차례

`orphan-repos.ts` 에 `orca repo list` 의 주 checkout 가운데 orch 로 워크트리를 만든 흔적이 있는 것을 고르는 함수와, 머신 폴더 `orphan-repos.json` 의 읽기와 쓰기를 더한다.

### 2. `loop/steps/orphan-repos.ts`

`ORCH_DIR` 가 있으면 돌지 않는다. 잠금을 기다리지 않고 잡고, 저장소마다 자식을 띄운다. 2분(느린 틱이 없으면 30초)이 지나면 새 저장소를 시작하지 않는다. 자식 환경에서 `ORCH_DIR`, `GH_REPO`, `GIT_DIR`, `GIT_WORK_TREE` 를 뺀다.

### 3. 문서

설계에 PR 1 검증에서 남은 이름 폴더의 권장안과 PR 3 이 만들 옵션을, 메인 코디네이터 설계의 "쓰기 명령 제한" 에 확인 방법을, `docs/data-schema.md` 에 머신 폴더의 두 파일을 적는다. 변경 조각을 더한다.

### 4. 테스트 `loop/steps/orphan-repos.spec.ts`

두 루프가 겹칠 때 한쪽만 자식을 띄움, 죽은 루프의 잠금 회수, 30분과 순서, 시간 한도, 한 저장소의 실패, 한 호스트의 연결 실패, `ORCH_DIR`, 흔적 없는 저장소를 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/loop/steps/orphan-repos.spec.ts skills/orch/tests/structure/loop-steps.spec.ts skills/orch/scripts/lib/cleanup/orphan-repos.spec.ts
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cleanup/orphan-repos.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/orphan-repos.spec.ts` | 수정 |
| `skills/orch/scripts/lib/coordinator/main-coordinator.ts` | 수정 |
| `skills/orch/scripts/lib/github/gh-tick.ts` | 수정 |
| `skills/orch/scripts/loop/orch-loop.ts` | 수정 |
| `skills/orch/scripts/loop/steps/orphan-repos.ts` | 신규 |
| `skills/orch/scripts/loop/steps/orphan-repos.spec.ts` | 신규 |
| `skills/orch/changes/orphan-other-repos.minor.md` | 신규 |
| `docs/data-schema.md` | 수정 |
| `docs/features/orch/orphan-cleanup/design.md` | 수정 |
| `docs/features/orch/orch-main-coordinator/design.md` | 수정 |
