# Phase 02. 회차 요약과 시한

**Execution profile**: standard

## 목표

회차와 대조 답의 결과를 `store/board/refresh-summary.json` 에 남기고, 메인 확인이 느려도 회차가 30초를 온전히 쓰게 한다.

**범위 외**: 보드 창의 화면과 단축키 `u`.

## 컨텍스트

**요구사항**: REQ3, REQ10

**근거 문서**: `docs/features/board/board-refresh/spec.md`, `docs/features/board/board-refresh/design.md` 의 "단축키"

- `board-refresh.ts` 의 `main` 은 시작 시각에서 30초를 세고, 그 안에 `guardWrite` 를 부른다.
- 자동 회차는 부모가 30초 뒤에 끊는다. 메인 확인이 없으므로 시작 시각부터 센다.

## 의도 메모

- 건너뛴 회차, 미리 보기, 다른 저장소의 차례를 기다리는 자동 회차는 요약을 쓰지 않는다. 앞 결과를 덮지 않는다.
- 메인 확인에서 거절된 명령도 요약을 쓰지 않는다. 회차가 시작되지 않았고, 이유는 명령의 출력에 있다.
- worker 확인은 이미 있는 `checkSelfWorker` 를 쓴다. 터미널 핸들이 없는 일반 셸은 지금처럼 허용한다.

## 작업 항목

### 1. `refresh-summary.schema.ts`, `refresh-summary.ts`

회차 번호, 대조 답이면 자료를 만든 회차 번호들, 끝난 때, 마지막 성공, 닫은 수, 체크한 수, 대조 중인 PR 수, 확인할 것의 수, 실패 이유. 실패하면 앞의 마지막 성공을 남긴다.

### 2. `board-refresh.ts`

회차가 끝나거나 던지면 요약을 쓴다. worker 확인과 메인 확인을 합쳐 50초로 제한하고, 그 뒤부터 30초를 센다. 답이 없는 대조를 `--ask` 의 `대조` 줄로 낸다.

### 3. 문서

설계의 구현 상태, `q` 의 절차, 도움말, 이슈 추적 설계의 설정 표, 변경 이력 조각.

### 4. 테스트

`refresh-summary.spec.ts` 에 성공, 실패, 던진 회차, 건너뛴 회차, 대조 답, 50초 초과, 느린 확인 뒤의 30초, worker 거절을 둔다.

## 검증

```bash
node --test skills/orch/scripts/lib/board/refresh-summary.spec.ts skills/orch/scripts/board/board-refresh.spec.ts
node scripts/run-tests.ts --changed --concurrency 2
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board/refresh-summary.ts` | 신규 |
| `skills/orch/scripts/lib/board/refresh-summary.schema.ts` | 신규 |
| `skills/orch/scripts/lib/board/refresh-summary.spec.ts` | 신규 |
| `skills/orch/changes/board-conditions-compare.minor.md` | 신규 |
| `skills/orch/scripts/board/board-refresh.ts` | 수정 |
| `skills/orch/scripts/board/board-conditions.ts` | 수정 |
| `skills/orch/scripts/lib/state-folders.ts` | 수정 (상태 이름) |
| `skills/orch/scripts/lib/help/board.ts` | 수정 |
| `skills/orch/scripts/lib/help/routines.ts` | 수정 (`q` 의 절차) |
| `docs/data-schema.md` | 수정 (생성) |
| `docs/features/board/board-refresh/design.md` | 수정 |
| `docs/features/orch/issue-tracking/design.md` | 수정 |
