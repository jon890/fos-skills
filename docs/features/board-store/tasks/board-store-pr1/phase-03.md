# Phase 03. board.ts 를 main(argv, io) 를 내보내는 CLI adapter 로 마무리한다

**Execution profile**: standard

## 목표

board.ts 가 `main(argv, io)` 를 테스트용으로 내보내고, 출력 꼴을 프로세스 없이 확인하는 adapter 테스트와 프로세스 계약 테스트를 더한다. 머리 주석의 잠금과 저장 설명을 store.ts 로 옮기고 ADR-029 와 구조 문서가 새 자리를 가리키게 한다.
이 phase 의 커밋이 "첫 커밋 묶음" 의 끝이다. 여기까지 기존 CLI 테스트를 고치지 않고 통과시킨 커밋 SHA 와 결과를 PR 본문에 적는다(설계 검증 전략의 REQ3).

**범위 외**: 기존 CLI 테스트를 옮기거나 지우는 일(phase 4, 5, 6). `parseEventTag`, `saveBoard` 다시 내보내기 지우기(phase 6).

## 컨텍스트

**요구사항**: REQ3

**근거 문서**: `docs/features/board-store/design.md`, `docs/adr/044-board-store-transaction.md`, `docs/adr/029-board-write-lock.md`, `docs/code-architecture.md`

설계의 "CLI adapter 가 지키는 것 (PR1)" 표와 "테스트 옮기기" 표의 출력 꼴, 프로세스 계약 행이 이 phase 의 테스트 대상이다. 설계 DECISION5 가 `main(argv, io)` 내보내기를 정했다. orch 가 board.ts 를 import 하지 않는다는 정적 테스트는 PR3 이 더한다.

지금 코드(phase 2 뒤):

- `board.ts` 의 `main(argv: string[]): number` 은 `process.stdout`, `process.stderr`, `process.env.BOARD_LOCK_WAIT_MS`, `process.cwd()` 를 직접 쓴다. 파일 끝 `if (import.meta.main)` 블록이 `process.exitCode = main(process.argv.slice(2))` 와 예외 시 `board.ts: <메시지>` 와 1 을 낸다.
- 머리 주석 129-131줄이 잠금과 종료 코드를 설명한다. 종료 코드 줄은 adapter 에 남고 잠금 설명은 store.ts 로 간다.
- `extensions/work-board/tests/board-run.ts` 가 `run`(spawnSync), `runAsync`, `tempBoard`, `write`, `item` 을 내보낸다. 이 phase 에서는 고치지 않는다(첫 커밋 묶음은 기존 테스트 파일을 고치지 않는다).
- `docs/adr/029-board-write-lock.md` 6줄 "현재 규칙의 원본" 이 `extensions/work-board/bin/board.ts` 의 머리 주석을 가리킨다.
- `docs/code-architecture.md` 33줄(`modules/work-board/` 설명), 214줄(`path.ts` 와 `item.ts` 설명)이 보드 모듈을 설명한다. 66줄의 board.ts 행과 216줄의 "orch 는 하위 프로세스로 보드 편집 명령을 실행한다" 는 PR1 뒤에도 맞으므로 그대로 둔다.

## 의도 메모

- `io` 는 `{ stdout(text: string): void; stderr(text: string): void; env: Record<string, string | undefined>; cwd: string }` 꼴이다. 테스트가 같은 프로세스에서 여러 번 불러도 `process.env` 를 바꾸지 않게 하려는 것이다.
- 예상하지 못한 예외의 `board.ts: <메시지>` 와 1 은 `import.meta.main` 블록에 남긴다. `main` 은 그 예외를 던진다.
- 기각: `board-run.ts` 의 `run` 을 이 phase 에서 프로세스 안 호출로 바꾼다. 기존 테스트를 고치지 않은 채 통과시킨다는 첫 커밋 묶음의 증거가 흐려진다. 새 도우미 파일을 둔다.

## 작업 항목

### 1. `extensions/work-board/bin/board.ts` 수정

- `export function main(argv: string[], io: BoardIo = processIo()): number`. 모든 출력은 `io.stdout`, `io.stderr`, 기본 경로는 `defaultBoardPath(io.cwd)`, 잠금 대기는 `io.env.BOARD_LOCK_WAIT_MS` 로 읽는다.
- `import.meta.main` 블록은 `main(process.argv.slice(2))` 를 부르고 지금과 같이 예외를 글로 바꾼다.
- 머리 주석: 사용법, 출력, 종료 코드, 자동 반영 기록, 배포 뒤 확인, PR 줄 설명은 남긴다. "쓰기는 <보드 파일>.lock 을 읽기부터 저장까지 잡는다…" 줄은 "잠금과 저장은 modules/work-board/store.ts 가 맡는다" 로 바꾸고 `BOARD_LOCK_WAIT_MS` 가 테스트용 한도라는 줄은 남긴다. 파일 쓰기 꼴(79-80줄)은 store.ts 머리 주석으로 옮긴다.

### 2. `modules/work-board/store.ts` 수정

- 머리 주석에 board.ts 에서 옮긴 저장 꼴과 잠금 설명을 더한다.

### 3. `extensions/work-board/tests/board-main-run.ts` 신규

- `runIn(file, args, env = {}): Result` 를 내보낸다. `main([...args, '--file', file], io)` 를 부르고 모인 stdout, stderr 와 종료 코드를 `board-run.ts` 의 `Result` 와 같은 꼴로 돌려준다. 예상하지 못한 예외는 `board.ts: <메시지>` 와 1 로 바꿔 프로세스와 같게 한다.

### 4. `extensions/work-board/tests/board-cli.spec.ts` 신규

프로세스 안(`runIn`)에서 출력 꼴을 본다.

- `list` 의 칸 맞춤과 단계 줄의 mark 번호, `✓` 표시.
- 쓰기 성공의 결과 JSON 한 줄(`set --exact` 의 키 `id`, `status`, `was`, `progress`, `rev`, `lines`).
- 경고 뒤 거절: `stages` 가 `merge=2` 인 `wait` 항목에 `set <id> doing --detail '참고 줄'` 을 주면 사건 단계 글 바뀜 경고가 먼저, "doing 항목에는 진행률이 필요하다" 거절 글이 뒤에 stderr 에 나오고 종료 코드 1, 보드 파일은 그대로다.
- 잠금 시간 초과의 글이 "보드 잠금을" 로 시작한다(`BOARD_LOCK_WAIT_MS=50` 을 `env` 로 주고 잠금 파일을 미리 만든다. `board-lock.spec.ts` 의 방법을 따른다).
- `steps` 의 stdout 은 `pyJson` 꼴이고 단계 밖 줄은 stderr 에 나온다.

실제로 띄우는 계약 테스트(`board-run.ts` 의 `run` 이나 `spawnSync`)는 몇 개만 둔다.

- `--help` 는 stdout 에 사용법, 종료 코드 0.
- 모르는 명령은 사용법과 오류를 stderr, 종료 코드 2.
- 없는 항목의 `step` 은 종료 코드 1.
- 빈 보드의 `get` 은 종료 코드 4.
- board.ts 를 다른 node 스크립트에서 import 해도 명령이 돌지 않는다(import 뒤 stdout 이 비고 보드 파일이 생기지 않는다).

### 5. 문서 수정

- `docs/adr/029-board-write-lock.md` 의 "현재 규칙의 원본" 줄: `extensions/work-board/bin/board.ts` 를 `modules/work-board/store.ts` 로 바꾸고 ADR-044 를 함께 가리킨다. 결정 본문은 고치지 않는다.
- `docs/code-architecture.md` 33줄과 214줄: `modules/work-board/` 에 보드 저장소(`store.ts`, 읽기와 트랜잭션과 저장)와 보드 동작(`ops.ts`, 메모리 보드에 동작 적용)이 있다는 것을 더한다. 설계 문서를 링크하고 내용을 다시 적지 않는다.
- 이 두 문서를 고친 뒤 한국어 점검: `node export-only-skills/korean-check/scripts/check.ts docs/adr/029-board-write-lock.md docs/code-architecture.md`.

## 검증

기존 CLI 테스트는 고치지 않은 채 모두 통과해야 한다(REQ3). 이 phase 의 커밋 SHA 를 PR 본문의 "첫 커밋 묶음" 근거로 남긴다.
ADR 을 고쳤으므로 ADR 검사를 돌린다(`skills/technical-design/references/adr-rules.md`). 제목과 status 를 바꾸지 않으므로 색인은 다시 만들 필요가 없고, `check` 가 색인 불일치를 함께 본다.

```bash
node scripts/run-tests.ts extensions/work-board/tests/board-cli.spec.ts
node scripts/run-tests.ts extensions/work-board/tests
node scripts/run-tests.ts --tsc-only
git diff --exit-code --diff-filter=MD origin/main -- extensions/work-board/tests
node export-only-skills/korean-check/scripts/check.ts docs/adr/029-board-write-lock.md docs/code-architecture.md
node skills/plan/scripts/adr-docs.ts check --changed-since origin/main
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `extensions/work-board/bin/board.ts` | 수정 (main(argv, io) 내보내기, 머리 주석 나누기) |
| `modules/work-board/store.ts` | 수정 (머리 주석) |
| `extensions/work-board/tests/board-main-run.ts` | 신규 |
| `extensions/work-board/tests/board-cli.spec.ts` | 신규 |
| `docs/adr/029-board-write-lock.md` | 수정 (현재 규칙의 원본 줄) |
| `docs/code-architecture.md` | 수정 (modules/work-board 설명) |
