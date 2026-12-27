# Phase 01. 폴더 이름 모듈

**Execution profile**: standard

## 목표

경로를 만들거나 폴더 이름을 비교하는 생산 코드가 `skills/orch/scripts/lib/work-folder.ts` 만 보고 `.orch` 를 쓴다. 결과 경로는 지금과 같다.

**범위 외**: 두 이름 읽기, 폴더 이동, `.foreman` 생성, `docs/data-schema.md` 와 사용자에게 보이는 폴더 이름, 안내 문장. 다른 worker 가 고치는 `skills/orch/scripts/board/`, `lib/board/`, `lib/github/`, `loop/`, `lib/cloud/` 에서는 아래 작업 항목이 적은 줄만 고친다.

## 컨텍스트

`skills/orch/scripts/lib/paths.ts` 의 `DEFAULT_ROOT` 가 지금 폴더 이름이다. `orchDir` 은 `ORCH_DIR` 이 있으면 그 값을 쓰고, 없으면 주 checkout 아래에 이 이름을 붙인다. 워크트리에서도 주 checkout 을 본다. git 밖이면 받은 폴더가 기준이다. `ensureIgnored` 는 그 상대 경로로 `info/exclude` 에 `/<상대경로>/` 를 넣는다.

보드 파일 글자는 `modules/work-board/locations.ts` 의 `BOARD_FILE` 이다. `modules/work-board/path.ts` 의 `boardPathIn` 이 루트와 붙인다. git 밖이면 `boardRoot` 가 홈을 고르므로 홈의 `.orch/board.json` 이 된다.

플러그인 훅 `extensions/work-board/hooks/register.js` 가 `locations.ts` 를 불러온다. 그 사슬에 들어가는 모듈은 `node:` 를 import 하면 `claude plugin test` 에서만 깨진다. 새 모듈은 import 가 없다.

import 범위는 `docs/code-architecture.md` 의 import 범위 절이다. `modules/kit/` 은 자기 폴더와 Node 내장만 불러온다. 다른 스킬은 자기 폴더와 `modules/` 만 불러온다. `scripts/core/` 는 lib 를 불러오지 못한다. lib 맨 위 파일 목록은 `skills/orch/tests/structure/core-boundary.spec.ts` 의 `LIB_TOP` 이다.

**요구사항**: REQ1

**근거 문서**: `docs/features/orch/foreman-folder/spec.md`, `docs/features/orch/foreman-folder/design.md`, `docs/code-architecture.md`

## 의도 메모

- kit 이나 harness-cleanup 에 이름 상수를 또 두지 않는다. 원본이 둘이면 다음 PR 이 한곳을 놓친다.
- `orchDir` 과 같은 일을 하는 함수를 합치지 않는다. 이 PR 은 글자만 바꾼다.
- `ensureIgnored` 의 두 번째 인자는 폴더 이름이 아니라 `ORCH_DIR` 로 쓰는 상대 경로다. 같은 값을 넘기기 위해 이름 함수의 결과를 넣는다.
- 정규식은 소스와 플래그가 지금과 같아야 한다. 보기 좋게 고치지 않는다.
- 주석, 안내 문장, 테스트 픽스처의 글자는 그대로 둔다. 구조 테스트가 그것들을 대상으로 삼지 않는다.

## 작업 항목

### 1. `skills/orch/scripts/lib/work-folder.ts` 를 만든다

import 는 없다. `node:` 도 없다.

- `workFolderName` 은 `.orch` 를 돌려준다.
- `workFolderRel` 은 이름과 나머지 조각을 `/` 로 붙인다. `workFolderRel("board.json")` 은 `.orch/board.json` 이다.
- `isWorkFolderName` 은 한 조각이 그 이름과 같은지 본다. `.orch-old` 와 `.foreman` 은 아니다.
- `workFolderNamePattern` 은 정규식에 넣을 이스케이프다. 지금 값의 문자열은 `\.orch` 이다.

`paths.ts` 의 `DEFAULT_ROOT` 는 `workFolderName` 의 결과로 바꾼다. `LIB_TOP` 에 `work-folder` 를 넣는다.

### 2. 경로를 만드는 생산 코드를 모듈로 바꾼다

아래는 글자를 바꾸는 줄이다. 기대 문자열은 그대로 `.orch` 다.

- `modules/work-board/locations.ts` 의 `BOARD_FILE` 은 `workFolderRel("board.json")` 이다. import 는 `../../skills/orch/scripts/lib/work-folder.ts` 다.
- `modules/work-board/board.schema.ts` 의 `STORED.path` 도 같은 값이다.
- `skills/orch/hooks/block-unqueued-heavy.ts` 의 `configOf` 두 `join` 은 `workFolderName` 을 쓴다. `ORCH_DIR` 이 저장소 안일 때만 따른다는 조건은 그대로다.
- `skills/orch/hooks/lib/bash-rules.ts` 는 `join(dirname(common), workFolderName(), "config.json")` 이다.
- `skills/orch/hooks/lib/worktree-path.ts` 의 `repoUsesOrch` 는 `join(root, workFolderName())` 이다.
- `skills/orch/scripts/ci/ci-log.ts` 의 로그 폴더는 `join(top, workFolderName(), "scratch", "ci-log")` 다. 위 주석은 고치지 않는다.
- `skills/orch/scripts/cleanup/remove-worktree.ts` 의 `OWN_FILES` 항목 `.orch/worker-specs` 는 `workFolderRel("worker-specs")` 다.
- `skills/orch/scripts/lib/advance/movement.ts` 의 `SKIP_DIRS` 항목은 `workFolderName` 이다.
- `skills/orch/scripts/lib/cleanup/orphan-repos.ts` 는 `join(repo, workFolderName())` 이다.
- `skills/orch/scripts/lib/terminal-rebind.ts` 의 `orchRoot` 는 `join(checkoutOf(cwd), workFolderName())` 이다. `orchDir` 으로 합치지 않는다.
- `skills/orch/scripts/lib/launch/worker-spec-copy.ts` 의 `workerCommonPath`, `ensureIgnored` 의 두 번째 인자, `from-workers` 와 `worker-specs` 와 `specs` 를 붙이는 `join` 은 이름 함수를 쓴다.
- `scripts/run-tests.ts` 의 홈 보드는 `join(homedir(), workFolderName(), "board.json")` 이다.
- `scripts/test-runner/check-no-process-tests.ts` 의 `SKIP_DIRS` 항목은 `workFolderName` 이다.
- `scripts/team-export/team-skill-content.ts` 의 건너뛰는 조각 가운데 `.orch` 만 `workFolderName` 으로 바꾼다.
- `scripts/docs/board-shot/demo.ts` 의 `join` 과 `.gitignore` 내용, 미리보기 경로의 폴더 조각은 이름 함수로 만든다. 만들어지는 문자열은 지금과 같다.
- `scripts/test-runner/record-git-contract.ts` 의 `a/.orch/board.json`, `check-ignore` 인자 `.orch/`, exclude 본문의 `.orch/` 는 이름 함수로 만든다. 계약 JSON 파일은 고치지 않는다. 함수가 같은 글자를 돌려주므로 출력은 같다.

다른 worker 와 겹치는 파일은 이 줄만 고친다.

- `skills/orch/scripts/board/board-approval.ts` 의 `cardRoot` 는 `` `${sep}${workFolderName()}${sep}` `` 를 `lastIndexOf` 에 넣는다.
- `skills/orch/scripts/lib/cloud/gate.ts` 는 `isWorkFolderName(basename(root))` 이다.
- `skills/orch/scripts/loop/steps/session-reclaim.ts` 의 `usesOrch` 는 `join(root, workFolderName())` 이다.

정규식은 `workFolderNamePattern` 을 소스에 넣는다. 상수는 `export` 하고, 옆 테스트가 `.source` 와 `.flags` 를 원문과 비교한다. 같으면 통과다.

`disposable.ts` 의 `ORCH_SPEC` 원문이다. 플래그는 없다. `inScratch` 의 `.orch/scratch` 는 이름에 `/scratch` 를 붙인 값이다.

```text
^\.orch\/worker-specs\/(?:spec-common\.md$|[0-9a-f]{12}\/)
```

`worker-spec-copy.ts` 의 `ORCH_RELATIVE` 원문이다. 플래그는 `gm` 이다.

```text
(^|[\s`'"(<[:=])(?:\.\/)?\.orch\/(?=(?:data|from-workers|specs(?=\/(?!spec-common\.md)))\/)
```

`spec-frontmatter.ts` 의 `MANAGED_PATH` 에서는 아래 조각만 바꾼다. 앞은 `(?:^|/)` 이고, 가운데는 패턴이고, 뒤는 `/data/` 다. 나머지 대안은 그대로다.

```text
(?:^|\/)\.orch\/data\/
```

`spec-lint.ts` 의 `INPUT_FOLDER` 원문이다. 플래그는 없다.

```text
^(?:\.\/)?\.orch\/(?:data|specs)\/
```

같은 파일의 `orchHandoffPrefix` 는 `.orch/` 와 `/.orch/` 비교를, 이름에 `/` 를 붙인 값으로 바꾼다. 빈 접두와 `ORCH_HANDOFF_PREFIX` 는 그대로다.

같은 파일의 `DATA_PATH` 전체 `.source` 는 아래다. `\.orch` 대안만 패턴으로 바꾸고 캡처는 유지한다. 플래그는 `g` 다.

```text
(?:\.orch|paths root\s*\)["']?)\/data\/((?:<[^>\n]*>|[^\s`'"()/<])+)
```

같은 파일의 클라우드 로컬 정규식은 모듈 상수 `CLOUD_LOCAL` 로 빼고 `export` 한다. 전체 `.source` 는 아래다. `\.orch\/` 대안만 패턴으로 바꾼다. 플래그는 없다.

```text
(?:^|[\s`'"(])((?:~\/|\/Users\/|\.orch\/)[^\s`'")]*)
```

같은 파일 909, 1691, 1697 의 안내 문장과 `ORCH_FORM` 은 고치지 않는다.

### 3. 불러올 수 없는 곳은 예외로 남긴다

코드를 고치지 않는다. 이유는 구조 테스트의 예외 목록에 적는다.

- `modules/kit/real-home-guard.ts` 의 `join(home, ".orch")`. kit 은 orch 를 import 할 수 없다.
- `skills/harness-cleanup/scripts/target_files.ts` 의 `ORCH_COMMON_SPEC`, `LOCAL_ORCH_GUIDES`, `parts.includes(".orch")`. 다른 스킬은 orch 를 import 할 수 없다.
- `scripts/team-export/neutral-wording.ts` 의 가림 낱말 `.orch`. 경로를 만들거나 폴더를 비교하지 않는다.

### 4. 구조 테스트 `skills/orch/tests/structure/work-folder.spec.ts`

주석과 문자열을 구분하는 스캐너가 주석을 뺀 뒤, 문자열과 템플릿과 정규식 본문만 본다. 그 리터럴에 한글이 있으면 건너뛴다. 주석과 안내 문장과 테스트 파일은 대상이 아니다.

글자 조건은 `.orch` 이고, 앞이 ASCII 글자나 숫자나 `_` 나 `.` 이면 빠진다. 단 앞이 `\` 와 `n` 처럼 이스케이프면 잡는다. 뒤가 ASCII 글자나 숫자나 `_` 나 `-` 이면 빠진다. 그래서 `deps.orchDir`, `mark.orch`, `.orch-last-used`, `.orch-hook-trust.lock` 은 잡히지 않고, `join(root, ".orch")` 와 `\.orch` 와 exclude 본문의 `\n.orch/` 는 잡힌다.

생산 `.ts`, `.js`, `.mjs` 를 찾는다. `*.spec.ts`, `*.test.ts`, `tests/` 디렉터리, `docs/` 는 뺀다. 허용은 새 모듈과 3번의 예외 셋뿐이다.

이 검사는 `readdirSync` 와 `withFileTypes` 로 그 생산 코드를 훑는다. `scripts/test-runner/test-select.ts` 의 `STRUCTURAL_CHECKS` 에 `extensions`, `modules`, `scripts`, `skills`, `githooks` 아래 `.ts`, `.js`, `.mjs` 로 등록한다. orch 스크립트를 고치면 이 검사가 골라진다.

가짜 소스 `join(root, ".orch")` 는 위반이다. 한글이 든 안내 문장, `deps.orchDir`, `` `.orch-last-used` ``, `mark.orch` 는 위반이 아니다. 저장소 생산 코드를 걸었을 때 허용 밖 위반은 0건이다. `paths.ts` 의 상수를 글자로 되돌리면 이 테스트가 실패한다.

옆에 `skills/orch/scripts/lib/work-folder.spec.ts` 를 둔다. 이름, 상대 경로, 조각 비교, 패턴이 `.orch` 만 맞고 `.orch-old` 는 못 맞는지 본다.

옆 테스트에 소스 단언을 더한다.

- `disposable.spec.ts` 는 `ORCH_SPEC.source` 가 위의 `ORCH_SPEC` 원문이고 `flags` 가 빈 문자열인지 본다. `inScratch(".orch/scratch")` 와 `inScratch(".orch/scratch/a")` 는 참이고 `inScratch(".foreman/scratch")` 는 거짓이다.
- `worker-spec-copy.spec.ts` 는 `ORCH_RELATIVE.source` 가 위의 원문이고 `flags` 가 `gm` 인지 본다.
- `spec-frontmatter.spec.ts` 는 `MANAGED_PATH.source` 가 지금 소스에서 `.orch` 대안만 패턴으로 바꾼 값이고 `flags` 가 `i` 인지 본다.
- `spec-lint.spec.ts` 는 `INPUT_FOLDER.source` 가 `INPUT_FOLDER` 코드 블록 전체와 같은지 본다. `DATA_PATH.source` 는 `DATA_PATH` 코드 블록 전체와 같다. `CLOUD_LOCAL.source` 는 `CLOUD_LOCAL` 코드 블록 전체와 같다. 플래그는 `DATA_PATH` 만 `g` 이고 나머지는 빈 문자열이다.

기존 테스트의 기대 문자열 `.orch` 는 바꾸지 않는다. 이미 있는 확인은 `paths.spec.ts` 의 워크트리, `ORCH_DIR`, git 밖, `modules/kit/tests/real-home-guard.spec.ts` 의 홈 보드, `modules/kit/tests/git-exec.spec.ts` 의 저장소 보드다.

## 검증

각 줄은 저장소 루트에서 실행한다.

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/work-folder.spec.ts skills/orch/tests/structure/work-folder.spec.ts skills/orch/tests/structure/core-boundary.spec.ts skills/orch/scripts/lib/paths.spec.ts modules/kit/tests/real-home-guard.spec.ts modules/kit/tests/git-exec.spec.ts skills/orch/scripts/lib/cleanup/disposable.spec.ts skills/orch/scripts/lib/launch/worker-spec-copy.spec.ts skills/orch/scripts/lib/spec/spec-frontmatter.spec.ts skills/orch/scripts/spec/spec-lint.spec.ts
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `skills/orch/scripts/lib/work-folder.ts` | 신규 |
| `skills/orch/scripts/lib/work-folder.spec.ts` | 신규 |
| `skills/orch/tests/structure/work-folder.spec.ts` | 신규 |
| `skills/orch/tests/structure/core-boundary.spec.ts` | 수정 |
| `skills/orch/scripts/lib/paths.ts` | 수정 |
| `modules/work-board/locations.ts` | 수정 |
| `modules/work-board/board.schema.ts` | 수정 |
| `skills/orch/hooks/block-unqueued-heavy.ts` | 수정 |
| `skills/orch/hooks/lib/bash-rules.ts` | 수정 |
| `skills/orch/hooks/lib/worktree-path.ts` | 수정 |
| `skills/orch/scripts/board/board-approval.ts` | 수정 |
| `skills/orch/scripts/ci/ci-log.ts` | 수정 |
| `skills/orch/scripts/cleanup/remove-worktree.ts` | 수정 |
| `skills/orch/scripts/lib/advance/movement.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/disposable.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/orphan-repos.ts` | 수정 |
| `skills/orch/scripts/lib/cloud/gate.ts` | 수정 |
| `skills/orch/scripts/lib/launch/worker-spec-copy.ts` | 수정 |
| `skills/orch/scripts/lib/spec/spec-frontmatter.ts` | 수정 |
| `skills/orch/scripts/lib/terminal-rebind.ts` | 수정 |
| `skills/orch/scripts/loop/steps/session-reclaim.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.ts` | 수정 |
| `scripts/docs/board-shot/demo.ts` | 수정 |
| `scripts/run-tests.ts` | 수정 |
| `scripts/team-export/team-skill-content.ts` | 수정 |
| `scripts/test-runner/check-no-process-tests.ts` | 수정 |
| `scripts/test-runner/record-git-contract.ts` | 수정 |
| `scripts/test-runner/test-select.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/disposable.spec.ts` | 수정 |
| `skills/orch/scripts/lib/launch/worker-spec-copy.spec.ts` | 수정 |
| `skills/orch/scripts/lib/spec/spec-frontmatter.spec.ts` | 수정 |
| `skills/orch/scripts/spec/spec-lint.spec.ts` | 수정 |
