# Phase 01. 하위 명령별 자식 프로세스 확인 점검 명령

**Execution profile**: standard

## 목표

테스트 파일이 자식 프로세스로 띄우는 orch 스크립트와 `bin/orch.ts <하위 명령>` 호출을 모아, 확인이 0 개인 하위 명령을 내는 점검 명령을 만든다.
테스트를 가볍게 하는 PR 이 하위 명령의 마지막 자식 프로세스 확인을 지우지 않았는지 숫자로 보게 하려는 것이다.

**범위 외**: 스킬 문서와 목록 등록(phase 02). CI 와 머지 전 검사에 이 명령을 거는 일(현재 0 개인 하위 명령이 있어 지금 걸면 main 이 깨진다).

## 컨텍스트

**요구사항**: REQ6

**근거 문서**: `docs/features/test-speed/spec.md`(REQ6, DECISION20), `docs/features/test-speed/design.md`(요구사항 연결 REQ6, "test-speed 스킬(PR3)")

- 명령 표는 `skills/orch/scripts/lib/commands.ts` 의 `COMMANDS`(행마다 `group`, `verb`, `script`, `prepend`, `retired`, `legacy`)와 `form(c)` 다. 같은 스크립트를 여러 행이 쓰면 `prepend` 첫 낱말(`set`, `--start`)이 행을 정한다.
- 테스트는 대개 `const SCRIPT = fileURLToPath(new URL('../scripts/board/board-edit.ts', import.meta.url))` 로 경로를 잡고 `spawnSync(process.execPath, [..., SCRIPT, 'set', ...])` 로 띄운다. 진입점은 `bin/orch.ts` 에 `'loop', 'status'` 처럼 묶음과 동작을 넘긴다.
- 테스트 파일 목록은 `scripts/run-tests.ts` 의 `discover(cwd)` 와 같은 기준(`tests/` 아래 `*.spec.ts`)을 쓴다.
- 검사기 꼴은 `scripts/check-skill-docs.ts`(머리 주석에 사용, 출력, 종료 코드, `isMainModule`)를 따른다.

## 의도 메모

- 정적 분석으로 센다. 테스트를 실제로 돌려 자식 프로세스를 가로채는 방법은 전체 테스트 시간이 들어 기각했다.
- 같은 스크립트의 여러 행은 그 파일 안 문자열 묶음(쉼표로 이어진 문자열 리터럴)의 첫 낱말이 `prepend` 첫 낱말과 같으면 센다. 근사치라 놓친 것은 리뷰가 받친다. `prepend` 가 빈 행은 스크립트를 띄우기만 해도 센다.
- import 문과 `import()` 의 경로는 자식 프로세스가 아니라 세지 않는다. 파일에 `spawn`, `spawnSync`, `execFile`, `execFileSync`, `fork`, `exec`, `execSync` 호출이 없으면 경로가 있어도 세지 않는다.
- 명령 표에 없는 `skills/orch/scripts/**` 경로를 띄우면 "명령 표에 없는 스크립트" 로 따로 보이고 실패로 치지 않는다.
- 종료 코드: 0 은 0 개인 하위 명령이 없음, 1 은 있음, 2 는 사용법 오류다. 스킬은 고치기 전과 뒤의 목록을 비교한다.
- 은퇴한 행(`retired`)은 세지 않고, 그 스크립트를 띄워도 "명령 표에 없는 스크립트" 로 보이지 않는다.
- 명령 표는 `--repo` 로 준 저장소의 `skills/orch/scripts/lib/commands.ts` 를 읽는다. 순수 함수는 행 목록을 인자로 받아 테스트가 작은 표를 준다.
- 옛 이름 호출(`bin/orch.ts wait-important`)도 행의 `legacy` 로 풀어 센다.
- 스크립트로 보는 것은 명령 표의 스크립트와 스스로 실행되는 진입 파일(shebang, `isMainModule`, `import.meta.main`, 맨 앞 `main()`)이다. `lib/`, `core/` 모듈은 자식 프로세스의 `-e` 코드가 import 하는 것이라 "명령 표에 없는 스크립트" 잡음이 되므로 뺀다.
- 알려진 한계: 테스트 데이터 안의 명령 문자열(훅 명령 예시)도 호출로 센다. 마지막 확인을 지운 PR 을 놓칠 수 있어 checks.md 에 한계로 적고 리뷰가 지운 테스트를 직접 본다.

## 작업 항목

### 1. `scripts/check-subcommand-tests.ts` 신규

- `export function scanLiterals(source: string)`: 주석을 건너뛰고 문자열 리터럴을 낸다(`${}` 든 템플릿은 빼고 그 식 안은 코드로 읽는다).
- `export function literalRuns(source: string): string[][]`: 쉼표로만 이어진 리터럴 묶음. import 경로는 뺀다.
- `export function scanTest(source: string, rows: Row[], scripts: Set<string>): { rows: Set<Row>; unmapped: Set<string> }`.
- `export function countCoverage(files: TestFile[], rows: Row[], scripts: Set<string>): { counts: Map<string, string[]>; unmapped: Map<string, string[]> }`.
- CLI: `node scripts/check-subcommand-tests.ts [--json] [--repo DIR]`. 기본 출력은 0 개인 하위 명령 줄(`ZERO orch board del`)과 명령 표에 없는 스크립트 줄(`UNMAPPED skills/orch/scripts/... <- 테스트 경로`), 마지막 요약 줄.

### 2. `scripts/tests/check-subcommand-tests.spec.ts` 신규

- 경로 상수와 spawn 으로 띄운 스크립트가 prepend 없는 행을 센다.
- 같은 스크립트의 여러 행 가운데 문자열 묶음 첫 낱말과 맞는 행만 센다.
- `bin/orch.ts` 에 묶음과 동작을 넘긴 호출을 센다(두 낱말 동작 포함).
- 진입점 호출에 묶음만 넣고(`[ENTRY, 'board', ...args]`) 동작은 도우미 호출(`orch(['set', ...])`)에서 주는 모양을 센다.
- 옛 이름 호출을 센다. 은퇴한 행은 세지 않고 UNMAPPED 로도 내지 않는다.
- `${}` 가 든 템플릿 뒤의 리터럴도 제대로 읽는다.
- import 만 한 경로, spawn 없는 파일은 세지 않는다.
- 명령 표에 없는 스크립트 경로는 UNMAPPED 로 보인다.
- 0 개인 하위 명령이 있으면 종료 코드 1, 없으면 0 이고 첫 줄 형식을 자식 프로세스로 띄워 확인한다(임시 저장소).

## 검증

```bash
node --test scripts/tests/check-subcommand-tests.spec.ts
node scripts/check-subcommand-tests.ts --repo .
```

두 번째 명령은 종료 코드 0 또는 1 이고 마지막 줄에 요약이 나온다.

## 변경 파일

| 파일 | 변경 |
|---|---|
| `scripts/check-subcommand-tests.ts` | 신규 |
| `scripts/tests/check-subcommand-tests.spec.ts` | 신규 |
