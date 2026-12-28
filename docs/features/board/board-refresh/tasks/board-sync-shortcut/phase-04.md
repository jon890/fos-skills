# Phase 04. 네 장면의 사진과 문서

**Execution profile**: standard

## 목표

승인받은 네 장면을 같은 데이터로 다시 찍을 수 있게 하고 문서를 맞춘다.

**범위 외**: 비교 사진은 커밋하지 않는다.

## 컨텍스트

`scripts/docs/render-board-shots.ts` 가 예시 저장소에서 실제 Claude Code 를 띄워 찍는다. 장면의 데이터는 `scripts/docs/board-shot/` 에 있다.

**요구사항**: REQ10

**근거 문서**: `docs/features/board/board-refresh/spec.md`, `docs/features/board/board-refresh/design.md`

## 의도 메모

- 도는 중 장면은 `u` 를 실제로 누르고, 가짜 `gh` 가 늦게 답하게 해 찍는다.

## 작업 항목

### 1. `--sync` 옵션과 장면 넷

`sync-idle`, `sync-running`, `sync-compare`, `sync-fail`. overview 의 보드에 요약만 바꿔 넣는다.

### 2. 문서

`behavior.md` 와 `README.md` 의 단축키와 결과 줄, 설계의 "단축키" 절과 PR 나눔의 10번 줄, 변경 이력 조각.

### 3. 문서 사진

`docs/images/board.png` 와 `extensions/work-board/working-indicator.png` 를 다시 찍는다. overview 에 요약을 넣어 결과 줄이 함께 보이게 한다.

### 4. `scripts/docs/render-board-shots.spec.ts`

네 장면의 요약이 형식에 맞고, 옵션을 잘못 주면 2 로 끝난다.

## 검증

```bash
node --test scripts/docs/render-board-shots.spec.ts
node scripts/run-tests.ts --changed --concurrency 2
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `scripts/docs/render-board-shots.ts` | 수정 |
| `scripts/docs/render-board-shots.spec.ts` | 수정 |
| `scripts/docs/board-shot/demo-sync.ts` | 신규 |
| `scripts/docs/board-shot/demo.ts` | 수정 |
| `scripts/docs/board-shot/capture.ts` | 수정 |
| `scripts/docs/board-shot/draw.ts` | 수정 |
| `extensions/work-board/references/behavior.md` | 수정 |
| `extensions/work-board/README.md` | 수정 |
| `extensions/work-board/changes/board-sync-shortcut.minor.md` | 신규 |
| `docs/features/board/board-refresh/design.md` | 수정 |
| `docs/images/board.png` | 수정 |
| `extensions/work-board/working-indicator.png` | 수정 |
