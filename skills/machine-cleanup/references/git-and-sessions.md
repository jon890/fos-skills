# 세션, 브랜치, 워크트리 정리

`survey_sessions.ts` 와 `survey_git.ts` 의 결과를 실행할 때 읽는다.
`$REPO` 는 저장소 경로, `$WT` 는 워크트리 경로, `$BR`, `$BR2` 는 브랜치 이름(`$REPO2` 는 그 브랜치의 저장소 경로), `$SURVEY` 는 조사 JSON 을 저장한 파일, `$PROCS` 는 `survey_sessions.ts --process-json-out` 파일이다.

## 에이전트 세션

**기본으로 직접 종료하지 않는다.** PID, 실행 시간, cwd 표를 보여 주고 사용자가 닫게 한다.

- 사용자가 PID 를 지정해 승인하면 아래 "프로세스 종료" 로 끝낸다.
- 그 세션의 cwd 워크트리에 미커밋 변경이 있으면 종료 전에 같이 알린다.

```bash
git -C "$WT" status --short --untracked-files=normal | wc -l
```

반복 helper 묶음은 부모 앱이 다시 띄우는 것이면 승인 뒤 종료해도 된다. 조사 출력의 `묶음 N` 번호와 PID 를 승인 질문에 적는다. `[묶음에서 뺌]` 으로 나온 프로세스는 `--group` 으로 끝나지 않는다.
무엇이 다시 띄우는지(예: IntelliJ 의 tailwind 플러그인이 `oxide-helper.js` 를 다시 띄운다) 한 줄로 적어 사용자에게 보인다.

### 프로세스 종료

`end_processes.ts` 로만 끝낸다. 이름이나 명령줄 일부로 찾아 끝내는 명령은 그 글자가 든 에이전트 세션까지 끝낸다.
`$PID` 는 승인한 세션, `$GROUP` 은 승인한 helper 묶음 번호다. 여럿이면 옵션을 거듭 준다.

```bash
node "$SKILL_DIR/scripts/end_processes.ts" "$PROCS" --pid "$PID"             # dry-run
node "$SKILL_DIR/scripts/end_processes.ts" "$PROCS" --pid "$PID" --apply
node "$SKILL_DIR/scripts/end_processes.ts" "$PROCS" --group "$GROUP"             # dry-run
node "$SKILL_DIR/scripts/end_processes.ts" "$PROCS" --group "$GROUP" --apply
```

대화 기록을 지우는 절차는 `targets.md` 의 「대화 기록 명령」 과 「워크트리가 사라진 대화 기록 명령」 에 있다.

## 워크트리

"제거 후보" 는 머지됨, 미커밋 변경 0, 그 브랜치의 stash 0, 사용 중 아님을 모두 만족한 것이다.
"제거 후보(PR 머지됨)" 는 머지됨 대신 머지된 PR 이 있는 것이고, 나머지 조건은 같다.
기준 브랜치와 같은 커밋에서 막 만든 워크트리도 머지됨으로 잡히므로, 경과 일수가 짧은 것은 사용자에게 한 번 더 확인한다.

**먼저 그 워크트리에 Orca 터미널이 붙어 있는지 본다.** `orch` 가 띄운 worker 의 워크트리는 `orch` 의 정리(`orch cleanup worktree`)가 지운다. 이 스킬이 `git worktree remove` 로 지우면 활동 중인 worker 가 종료된다.

```bash
orca terminal list --json
```

- `worktreePath` 가 `$WT` 이거나 그 아래인 터미널이 하나라도 있으면 이 스킬이 지우지 않는다. 사용자에게 `orch` 의 정리(`orch cleanup worktree`, `orch cleanup sweep`)로 넘기라고 알리고 건너뛴다.
- `orca` 가 응답하지 않아 목록을 읽지 못해도 건너뛴다. 확인하지 못한 워크트리는 지우지 않는다.
- 붙은 터미널이 없고 PR 이 머지된 워크트리만 아래로 지운다.

지우기 직전에 아래를 돌린다. `git worktree remove` 는 git 이 무시하는 `.env` 와 안쪽의 다른 git 저장소까지 말없이 지운다. `남김` 이 나오면 지우지 않고 그 경로와 이유를 사용자에게 알린다.

```bash
node "$SKILL_DIR/scripts/check_worktree.ts" "$WT"
```

Orca 관리 워크트리는 Orca 명령으로 지우고 기록을 정리한다. 그 밖은 git 으로 지운다.

```bash
orca worktree rm --worktree "path:$WT"
git -C "$REPO" worktree prune -n -v
git -C "$REPO" worktree prune
```

```bash
git -C "$REPO" -c status.showUntrackedFiles=normal worktree remove "$WT"
```

- `--force` 는 쓰지 않는다. 미커밋 변경이 있으면 거절되는 것이 맞다. `-c` 는 빼지 않는다. 새 파일을 숨기도록 설정한 저장소에서는 git 이 거절하지 않고 새 파일까지 지운다.
- "기록만 남음"(prunable)은 디렉터리가 이미 없는 기록이므로 `git -C "$REPO" worktree prune` 만 돌린다.
- `worktree prune` 은 저장소의 기록을 모두 지운다. `-n -v` 출력이 승인한 워크트리뿐일 때만 돌린다.
- "PR 확인 필요"는 upstream 이 사라졌지만 머지 판정이 안 된 것이다. squash 머지일 수 있으므로 아래 「PR 확인 필요 브랜치 점검」 으로 확인한 뒤에만 제거한다.
- 워크트리에 체크아웃된 브랜치는 브랜치 후보에서 빠진다. 워크트리를 지운 뒤 아래 「워크트리를 지운 뒤 남는 브랜치」 로 이어서 처리한다.

### 워크트리를 지운 뒤 남는 브랜치

워크트리 묶음을 승인받을 때 그 워크트리의 브랜치까지 같은 승인 범위로 묻는다(3단계 질문에 적는다). 브랜치를 따로 승인받으려고 다시 묻지 않는다.
워크트리를 지운 직후 `survey_git.ts` 를 새 파일 `$SURVEY2` 로 다시 돌리고, 지운 워크트리의 브랜치(1단계 조사의 `브랜치=` 값) 가운데 `삭제 후보(-d)` 로 올라온 것만 `--branch "${REPO}:${BR}"` 로 골라 지운다.
`삭제 후보(-d)` 는 그 브랜치가 기준 브랜치에 이미 포함된 것이라 원격에 없는 커밋이 0 이다. 다른 분류(`PR 머지됨(-D)`, `PR 확인 필요(-D)`)나 후보에 오르지 않은 이름은 이 승인으로 지우지 않고 아래 「브랜치」 절차로 따로 묻는다.
`--branch` 를 빼면 워크트리와 상관없는 다른 머지된 브랜치까지 지우므로 승인 범위를 넘는다. 다른 저장소에 있는 같은 이름의 브랜치를 지우지 않도록 저장소 경로를 함께 준다.

```bash
node "$SKILL_DIR/scripts/survey_git.ts" --json-out "$SURVEY2"
node "$SKILL_DIR/scripts/delete_branches.ts" "$SURVEY2" --only merged --branch "${REPO}:${BR}" --branch "${REPO2}:${BR2}"           # dry-run
node "$SKILL_DIR/scripts/delete_branches.ts" "$SURVEY2" --only merged --branch "${REPO}:${BR}" --branch "${REPO2}:${BR2}" --apply
```

## 브랜치

1단계의 조사 파일을 `delete_branches.ts` 에 넘겨 dry-run 을 먼저 보이고, 사용자 승인 뒤에 `--apply` 를 붙여 돈다.
`--only` 는 승인받은 묶음에 맞춰 고른다. `merged` 는 삭제 후보(`-d`), `pr-merged` 는 PR 머지됨(`-D`)이다. 묶음의 일부만 승인받았으면 `--branch REPO:NAME` 으로 좁힌다. 원격 브랜치는 이 스킬에서 지우지 않는다.

```bash
node "$SKILL_DIR/scripts/delete_branches.ts" "$SURVEY" --only merged
node "$SKILL_DIR/scripts/delete_branches.ts" "$SURVEY" --only merged --apply
```

### 지우는 기준

**삭제 후보(`-d`)가 `not fully merged` 로 거절될 수 있다.** 로컬 main 이 뒤처졌거나 detached HEAD 이면 원격 기준 브랜치에 포함된 브랜치도 거절된다. 스크립트가 이때의 `-D` 조건을 확인하므로 사용자 체크아웃(로컬 main pull 등)은 바꾸지 않는다.

**스크립트가 건드리지 않는 것.**

- `PR 확인 필요(-D)`: 머지된 PR 은 있으나 커밋이 다르거나 upstream 만 사라진 브랜치다. 같은 이름을 다시 써서 PR 이후 커밋을 쌓았을 수 있다. 아래 「PR 확인 필요 브랜치 점검」 으로 확인한 뒤 사용자가 판단한다.
- `gh 확인 실패`(JSON 의 `pr_state` 가 `error`): 분류가 "유지" 여도 지우지 않는다. `--gh-timeout` 을 늘려 다시 조사하거나, 보고에 확인하지 못했다고 적는다.

### PR 확인 필요 브랜치 점검

브랜치마다 지워도 잃는 커밋이 없는지 읽기 전용으로 확인한다.

```bash
node "$SKILL_DIR/scripts/check_pr_branches.ts" "$SURVEY"
```

판정은 원격에 없는 로컬 커밋 수로 정한다.

- `잃는 커밋 없음`(0개): 지워도 잃는 커밋이 없다. PR 이 머지 없이 닫힌 브랜치(`CLOSED`, head 가 tip 과 같음)도 이 수로 판단한다. 사용자 승인 뒤 지운다.
- `로컬 커밋 N개, 사용자 판단`: 지우면 그 커밋을 잃는다. 사용자가 정한다.
- `로컬 커밋 수 확인 실패, 사용자 판단`: 잃는 커밋이 있는지 확인하지 못했다. 그 사실을 알리고 사용자가 정한다.
- `tip 바뀜, 다시 조사`와 `브랜치 없음, 다시 조사`: 조사 뒤 브랜치가 움직였다. 지우지 않고 `survey_git.ts` 를 다시 돌린다.
