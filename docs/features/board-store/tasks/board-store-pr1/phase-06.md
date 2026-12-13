# Phase 06. board.spec 테스트를 옮기고 board.ts 의 다시 내보내기를 지운다

**Execution profile**: standard

## 목표

`board.spec.ts` 를 phase 4 와 같은 기준으로 저장소 interface 테스트, adapter 테스트, 프로세스 계약 테스트로 나누고, board.ts 가 테스트를 위해 남겨 둔 `parseEventTag`, `saveBoard` 다시 내보내기를 지운다. 이 phase 뒤 board.ts 는 인자 해석, 동작 옮기기, 글 만들기, 종료 코드만 맡고 `main` 하나만 내보낸다(설계 REQ3 행).

**범위 외**: orch 쪽 테스트와 호출부(PR2, PR3). `board-lock.spec.ts` 의 경쟁 사례 자체(import 경로만 바꾼다), `file-lock.spec.ts`.

## 컨텍스트

**요구사항**: REQ1, REQ3

**근거 문서**: `docs/features/board-store/spec.md`, `docs/features/board-store/design.md`

나누는 기준은 phase 4 와 같고, 원본은 설계의 "테스트 옮기기" 절이다. 상태 사례는 `board-tx.ts`(phase 4), 출력 꼴 사례는 `board-main-run.ts` 의 `runIn`(phase 3), 프로세스 계약은 `board-cli.spec.ts`(phase 3)가 받는다.

- `board.spec.ts` 는 648줄, `test(` 53개다. `board-run.ts` 대신 17줄에 `BOARD` 경로를 두고 `spawnSync` 로 띄운다.
- 기본 보드 위치 사례(2026-12-13 기준 459줄 근처의 git 밖 cwd 와 `HOME`, 490줄 근처의 git 저장소의 `.orch/board.json`)는 프로세스의 cwd 와 `HOME` 환경을 바꿔 띄워야 재현된다. 실제로 띄우는 계약 사례로 남긴다.
- `extensions/work-board/tests/event-tags.spec.ts` 3줄이 `parseEventTag` 를 `../bin/board.ts` 에서 import 한다. `../hooks/event-tags.js` 에서 import 하게 바꾼다.
- `extensions/work-board/tests/board-lock.spec.ts` 6줄이 `saveBoard` 를 `../bin/board.ts` 에서 import 한다. `../../../modules/work-board/store.ts` 로 바꾼다. 여러 프로세스가 함께 쓰는 사례는 그대로 board.ts 를 띄운다.
- `board.ts` 143줄 `export { parseEventTag } from '../hooks/event-tags.js'` 와 phase 2 에서 둔 `saveBoard` 다시 내보내기를 지운다. board.ts 에서 import 하는 곳은 `git grep -nE "from '[^']*bin/board.ts'" -- '*.ts' '*.js'` 로 찾는다. URL 문자열로 경로만 쓰는 곳(`skills/orch/scripts/lib/board-file.ts:14`, `board-run.ts`, orch 테스트)은 import 가 아니라 띄우기만 한다.

## 의도 메모

- phase 4 와 같이 파일을 그 자리에서 바꾸고, 줄인 사례는 PR 본문의 "테스트 옮기기 대조 표" 에 옛 이름과 새 자리를 한 줄씩 더한다.
- `board.spec.ts` 의 사용법, `--help`, 종료 코드 2 사례와 "import 해도 명령이 돌지 않는다" 사례(472줄 근처)가 `board-cli.spec.ts` 와 겹치면 `board-cli.spec.ts` 쪽 하나만 남긴다.
- 기각: `board-run.ts` 를 지운다. `board-lock.spec.ts` 의 경쟁 사례와 `board-cli.spec.ts` 의 계약 사례가 `run`, `runAsync` 를 쓴다.

## 작업 항목

### 1. `extensions/work-board/tests/board.spec.ts` 수정

- 사례마다 상태 쪽(`tx`), 출력 쪽(`runIn`), 프로세스 계약(그대로 띄움)으로 나눈다. 거절은 `refusal.kind`, 경고는 `warnings[].kind` 로 본다.
- 같은 id 를 동시에 만드는 사례(53줄)처럼 여러 프로세스가 함께 쓰는 사례는 그대로 띄운다.

### 2. `extensions/work-board/tests/event-tags.spec.ts`, `board-lock.spec.ts` 수정

- import 경로만 바꾼다.

### 3. `extensions/work-board/bin/board.ts` 수정

- `parseEventTag`, `saveBoard` 다시 내보내기를 지운다. 위 `git grep` 결과에 board.ts 를 import 하는 다른 곳이 없어야 한다.

## 검증

이 phase 가 마지막이라 바뀐 파일이 영향을 주는 orch 테스트까지 `--changed` 로 돈다. orch 테스트는 board.ts 를 띄우므로 CLI 출력이 같으면 그대로 통과해야 한다(REQ3).

```bash
node scripts/run-tests.ts extensions/work-board/tests/board.spec.ts extensions/work-board/tests/event-tags.spec.ts extensions/work-board/tests/board-lock.spec.ts
node scripts/run-tests.ts extensions/work-board/tests
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `extensions/work-board/tests/board.spec.ts` | 수정 |
| `extensions/work-board/tests/event-tags.spec.ts` | 수정 (import 경로) |
| `extensions/work-board/tests/board-lock.spec.ts` | 수정 (import 경로) |
| `extensions/work-board/bin/board.ts` | 수정 (다시 내보내기 제거) |
