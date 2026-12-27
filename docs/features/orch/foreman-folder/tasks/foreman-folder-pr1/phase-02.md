# Phase 02. 저장된 경로 목록

**Execution profile**: standard

## 목표

설계의 이동 앞뒤의 경로 절에, 다음 PR 이 따라갈 저장된 경로와 키의 표를 채운다.

**범위 외**: 경로를 읽는 동작, 기록을 고치는 동작, `docs/data-schema.md` 의 폴더 이름. phase 01 의 모듈을 다시 고치지 않는다.

## 컨텍스트

`docs/features/orch/foreman-folder/design.md` 의 이동 앞뒤의 경로 절은 종류만 적고, 저장된 경로와 키의 목록은 PR 1 이 만든다고 적혀 있다. 그 문장 자리에 표를 두고, `ORCH_DIR` 로 정한 다른 위치와 링크인 `.orch` 는 옮기지 않는다는 문장은 남긴다.

표의 칸은 파일, 필드, 절대 경로인지, 키인지, 쓰는 함수, 읽는 함수다. 칸의 함수 이름은 그 파일을 열어 확인한 것만 적는다. 추측으로 채우지 않는다.

폴더 안의 상대 경로(`store/...` 처럼 폴더와 함께 움직이는 값)는 이름 변경의 대상이 아니다. 표 위에 그 사실을 한 문장으로 적고 행으로 풀지 않는다.

**요구사항**: REQ1

**근거 문서**: `docs/features/orch/foreman-folder/design.md`, `docs/features/orch/foreman-folder/spec.md`

## 의도 메모

- 설계의 결정 표와 PR 나눔은 바꾸지 않는다.
- 계획 폴더를 설계가 가리키게 하지 않는다.
- 행이 없는 종류는 연 파일 이름을 적고, 폴더 이름이 든 저장 필드가 없다고 한 문장으로 남긴다.

## 작업 항목

### 1. 종류마다 저장 필드를 읽고 표를 채운다

설계 표의 종류마다 아래 파일을 연다. 저장 값이 작업 폴더 조각을 가질 수 있거나, 키가 그런 경로이면 한 행이다.

- 다른 저장소의 보드를 가리키는 설정. `skills/orch/scripts/core/config-keys.ts` 의 `finish.board` 를 읽는 곳은 `skills/orch/scripts/lib/board/board-file.ts` 다.
- 같은 설정의 `cleanup.board` 는 `skills/orch/scripts/lib/cleanup/cleanup-settings.ts` 의 `cleanupSettings` 가 읽는다. `skills/orch/scripts/cleanup/handoff-cleanup.ts` 가 그 값을 `boardPath` 에 넘긴다. `board-file.ts` 가 `cleanup.board` 를 직접 읽지는 않는다.
- git 이 추적하는 설정. 강제 추가될 수 있는 `config.json`, `overlay.md`, `hooks/` 안에 경로 값이 있는 키만 적는다. 키가 없으면 그 사실을 적는다.
- 대기 목록. `skills/orch/scripts/lib/launch/launch-wait-row.ts` 의 `LaunchRequest.spec`. 쓰고 읽는 규칙은 그 파일 주석의 `launch-queue.ts` 에서 확인한다.
- 클라우드 기록. `skills/orch/scripts/lib/cloud/cloud-sessions.schema.ts` 의 `CloudRecord.spec`. 읽고 쓰는 곳은 그 파일 주석의 `records.ts` 다.
- 클라우드가 세는 orch 루트. `skills/orch/scripts/lib/cloud/cloud-active.schema.ts` 의 `CloudActive.root`. 새 줄은 `gate.ts` 의 `noteActive` 가 `real(orchDir(repo))` 로 적는다. `ORCH_DIR` 이 있으면 그 경로의 실제 경로다.
- 이미 적힌 `CloudActive.root` 는 끝 슬래시나 링크를 거친 경로일 수 있다. `untrackedClouds` 는 basename 이 폴더 이름인 줄만 작업 폴더로 되짚는다.
- 승인 미리보기. `skills/orch/scripts/core/approvals.schema.ts` 의 `Preview.path` 와 `source.path`.
- `launched-workers.schema.ts` 와 `remote-runs.schema.ts` 의 `worktree` 는 연다. 작업 폴더 조각이 없는 워크트리 경로는 행으로 넣지 않는다. 왜 빠졌는지 한 문장으로 적는다.
- 보드나 지시서 경로를 키로 쓰는 기록. `skills/orch/scripts/lib/advance/step-ready.schema.ts` 의 `boards` 키. 키를 만드는 함수는 `skills/orch/scripts/lib/advance/step-ready.ts` 의 `boardKey` 다. 파일이 있으면 `realpathSync` 결과이고, 없으면 `resolve` 결과다.
- 지시서와 첨부 안의 절대 경로. 저장 레코드가 아니면 행의 필드를 함수로 적는다. `skills/orch/scripts/lib/launch/worker-spec-copy.ts` 에서 절대 경로를 바꾸는 함수 이름을 적는다.
- 세션이 넘긴 경로 인자. 진입점이 경로만인 인자를 바꾸는지 `skills/orch/scripts/` 의 명령 진입을 본다. 아직 없으면 없다고 적고, 연 파일을 남긴다.

승인 미리보기의 잘림은 `skills/orch/scripts/board/board-approval.ts` 의 `cardRoot` 가 `${sep}.orch${sep}` 로 자른다. 그 함수를 쓰는 쪽으로 적는다.

### 2. 목록이 남는지 테스트로 고정한다

`skills/orch/tests/structure/foreman-folder-inventory.spec.ts` 를 만든다. 설계 파일을 읽어 표 머리 `파일`, `필드`, `절대 경로인지`, `키인지`, `쓰는 함수`, `읽는 함수` 가 있는지 본다.

아래 글자가 하나라도 없으면 실패다.

- `finish.board`, `board-file.ts`
- `cleanup.board`, `cleanup-settings.ts`, `handoff-cleanup.ts`
- `launch-wait-row.ts`, `LaunchRequest.spec`
- `cloud-sessions.schema.ts`, `CloudRecord.spec`
- `cloud-active.schema.ts`, `CloudActive.root`
- `approvals.schema.ts`, `Preview.path`
- `step-ready.ts`, `boardKey`, `realpathSync`, `resolve`
- `worker-spec-copy.ts`
- `ORCH_DIR`, `링크`, `옮기지 않는다` 가 한 문단에 있다

표의 필드 칸에는 위 글자를 그대로 적는다. 함수 이름을 다른 파일로 적거나 필드가 빠지면 이 테스트가 실패한다.

`docs/features/orch/foreman-folder/design.md` 만 함께 고친다. 커밋 전에 `check_feature.ts` 와 문서 검사를 통과시킨다.

## 검증

각 줄은 저장소 루트에서 실행한다.

```bash
node scripts/run-tests.ts skills/orch/tests/structure/foreman-folder-inventory.spec.ts
node skills/plan/scripts/check_feature.ts docs/features/orch/foreman-folder/spec.md --design docs/features/orch/foreman-folder/design.md --base origin/main
node export-only-skills/korean-check/scripts/check.ts --diff origin/main -- docs/features/orch/foreman-folder/design.md
node skills/plan/scripts/adr-docs.ts check --changed-since origin/main
```

## 변경 파일

| 파일 | 변경 |
| --- | --- |
| `docs/features/orch/foreman-folder/design.md` | 수정 |
| `skills/orch/tests/structure/foreman-folder-inventory.spec.ts` | 신규 |
