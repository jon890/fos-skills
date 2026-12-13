# Phase 05. PR 줄과 worker 줄 CLI 테스트를 저장소 interface 테스트로 옮긴다

**Execution profile**: standard

## 목표

PR 줄과 worker 줄의 CLI 테스트를 phase 4 와 같은 기준으로 저장소 interface 테스트와 adapter 테스트로 바꾼다. 확인하던 동작은 줄이지 않는다(스펙 DECISION9).

**범위 외**: `board.spec.ts`, `event-tags.spec.ts`, `board-lock.spec.ts` 와 board.ts 의 다시 내보내기 지우기(phase 6). orch 쪽 테스트(PR2, PR3).

## 컨텍스트

**요구사항**: REQ1, REQ3

**근거 문서**: `docs/features/board-store/spec.md`, `docs/features/board-store/design.md`

나누는 기준은 phase 4 와 같고, 원본은 설계의 "테스트 옮기기" 절이다. 상태 사례는 `board-tx.ts` 의 `tx`, `seed`, `itemOf`(phase 4 에서 만들었다)로, 출력 꼴 사례는 `board-main-run.ts` 의 `runIn`(phase 3)으로 바꾼다. 프로세스 계약은 `board-cli.spec.ts`(phase 3)에 이미 있다.

이 phase 가 바꿀 파일(2026-12-13 기준 `test(` 수): `board-pr-rows.spec.ts`(42), `board-pr-row-assign.spec.ts`(1), `board-workers.spec.ts`(15). 모두 `board-run.ts` 의 `run`, `write`, `item`, `tempBoard` 를 쓴다.

- `--pr-rows`, `--links`, `--facts` 는 phase 1 에서 `string | unknown` 으로 받는다. 상태 사례는 해석한 값으로 넘기고, JSON 해석 실패와 꼴 검사의 글을 보던 사례(예: `board-pr-rows.spec.ts:565` 의 "비지 않은 목록")는 `runIn` 에 남긴다.
- `--if-pr-rev`, `--if-design` 지문 사례는 동작의 `guard` 로 넘기고 `stale` 을 본다. 이미 반영한 PR 의 `pr-row-merge` 가 지문을 보기 전에 바뀐 것 없이 끝나는 순서(`board.ts` 의 `pr-row-merge` 갈래)를 보던 사례는 `changed: false` 로 본다(설계 DECISION7).

## 의도 메모

- phase 4 와 같이 파일을 그 자리에서 바꾸고, 줄인 사례는 PR 본문의 "테스트 옮기기 대조 표" 에 옛 이름과 새 자리를 한 줄씩 더한다.
- 상태 사례는 `refusal.kind` 와 `warnings[].kind` 로 판정하고 글을 단언하지 않는다. 글은 계약이 아니다(설계 "거절과 경고의 종류").

## 작업 항목

### 1. `board-pr-rows.spec.ts`, `board-pr-row-assign.spec.ts` 수정

- `pr-rows-apply`, `pr-row-sync`, `pr-row-merge`, `pr-row`, `feature-advance --pr-rows`, `worker-add --pr-row` 의 상태 사례를 `tx` 로 바꾼다. 결과 JSON 의 키(`pr-rows` 의 `created`, `kept`, `removed`, `unassigned`, `pr-row-unpicked`)는 `outcomes[0].value` 로 본다.
- 일반 줄에 PR 줄 진행을 쓸 때의 경고는 `warnings[].kind === 'hand-line'` 으로 본다.

### 2. `board-workers.spec.ts` 수정

- `worker-add`, `worker-end`, `worker-set`, `worker-link` 의 상태 사례를 `tx` 로 바꾼다.
- `worker-link` 가 한 잠금, 한 번 저장으로 줄의 pr 과 항목 pr 칸을 함께 바꾸는 사례는 `transact` 한 번 뒤 둘 다 바뀌었는지, 맞는 줄이 없을 때 거절되고 둘 다 그대로인지 본다(REQ1 의 전부 또는 전무).
- 맞는 줄이 없는 `worker-set` 은 `changed: false`, `saved: false` 다.

## 검증

```bash
node scripts/run-tests.ts extensions/work-board/tests/board-pr-rows.spec.ts extensions/work-board/tests/board-pr-row-assign.spec.ts extensions/work-board/tests/board-workers.spec.ts
node scripts/run-tests.ts extensions/work-board/tests
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `extensions/work-board/tests/board-pr-rows.spec.ts` | 수정 |
| `extensions/work-board/tests/board-pr-row-assign.spec.ts` | 수정 |
| `extensions/work-board/tests/board-workers.spec.ts` | 수정 |
