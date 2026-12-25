# 리눅스 컴퓨터 정리 절차

대상이 리눅스일 때 읽는다. SSH 로 접속하는 서버와 이 컴퓨터가 리눅스인 경우가 같은 절차다. 단계 번호와 통과 조건의 뜻은 SKILL.md 의 실행 절차 표와 같다.
명령은 모두 이 컴퓨터에서 돌린다. 서버에는 `sh` 와 표준 명령만 있으면 되고, 스킬을 설치하지 않는다.

서버 설정 파일은 선택이다. 없으면 어느 서버에나 있는 것(npm 과 apt 캐시, journal, 휴지통, 쓰지 않는 Docker 이미지)만 정리 후보로 나온다.
백업이나 저장소까지 정리하거나 지킬 폴더를 정하려면 [서버 설정 파일](server-config.md)을 만든다.

`$WORK` 는 이 서버의 이번 정리에 쓰는 파일을 둘 세션 임시 폴더다. 서버마다 새 폴더를 쓴다.

```bash
TARGET="$WORK/target.json"; SURVEY="$WORK/survey.json"; CLEAR="$WORK/clearance.json"; IMAGES="$WORK/images.tsv"; GIT="$WORK/git.json"; ORPHANS="$WORK/orphans.json"; HERMES="$WORK/hermes.tsv"
```

## 0. 대상과 설정 확인

`$HOST` 는 사용자가 말한 SSH 접속 이름이나 주소다. 이 컴퓨터가 대상이면 `--host "$HOST"` 대신 `--local` 을 쓴다.

```bash
node "$SKILL_DIR/scripts/server_target.ts" --host "$HOST" --json-out "$TARGET"
```

**사용자가 접속 이름을 말하지 않았으면 추측해서 접속하지 않는다.** `server_target.ts --list` 가 등록된 설정의 접속 이름을 보인다. 하나로 좁혀지지 않으면 묻는다.

| 종료 코드 | 뜻 | 다음 |
| --- | --- | --- |
| 0 | 설정이 없는 서버이거나, 설정을 찾았고 형식이 맞다 | 1단계 |
| 3 | 설정이 틀렸거나, 이 서버의 설정인지 확인하지 못했다 | 1단계 조사만 하고 「실패 처리」 로 간다 |
| 1 | 접속하지 못했다 | 「실패 처리」 |
| 4 | 리눅스가 아니다 | 맥이면 그 맥에서 스킬을 실행하라고 알린다 |

설정 파일을 만드는 순서와 항목의 뜻은 [서버 설정 파일](server-config.md), 설정을 찾는 규칙은 `server_target.ts` 머리 주석이 소유한다.

`설정의 사용자와 지금 사용자가 다르다` 는 설정의 `~/` 가 다른 홈을 가리킨다는 뜻이다. 그 사용자로 로그인해 다시 돌린다.

## 1. 조사

디스크 전체의 큰 폴더를 재느라 몇 분 걸릴 수 있어 백그라운드로 돌린다.

```bash
node "$SKILL_DIR/scripts/server_survey.ts" "$TARGET" --json-out "$SURVEY"
node "$SKILL_DIR/scripts/server_classify.ts" "$SURVEY" --target "$TARGET" --clearance-out "$CLEAR" --images-out "$IMAGES" --git-out "$GIT" --orphans-out "$ORPHANS" --hermes-out "$HERMES"
```

- 통과 조건: 두 명령이 종료 코드 0 이다.
- **`server_classify.ts` 가 3 이면 실행이 막힌 것이다. 승인 질문도 삭제도 하지 않고 「실패 처리」 로 간다.** 보고에는 조사 결과와 「실행 차단」 절의 범주, 원인을 적는다. 이때는 `server_delete.ts` 도 종료 코드 5 로 거부한다.
- 정리 전 수치는 「정리 전 수치」 절이다. 5단계에서 같은 값을 다시 읽는다.
- 디스크 전체의 큰 폴더는 크기만 알린다. 여기서 새 정리 후보를 만들지 않는다.
- 「건너뛴 항목」 과 「설정에 적으면 더 정리할 수 있는 것」 은 보고에 한 번 옮긴다. 사용자가 설정을 만들겠다고 하면 [서버 설정 파일](server-config.md)의 순서대로 돕는다.
- 조사는 서버의 파일을 바꾸지 않는다. 설정에 `repos` 가 있으면 `git fetch --prune` 이 원격 ref 만 바꾼다. 운영 checkout 의 fetch 는 설정의 잠금 아래에서 하고, 잠금을 얻지 못하면 건너뛴다(`fetch: 잠금 실패`).

## 2. 후보 분류

`server_classify.ts` 가 등급을 붙였다. 등급 규칙은 `linux-targets.md` 가 소유한다.
`원인 확인 필요:` 가 붙은 유지 항목은 그 문서의 「자동 정리가 놓친 것」 대로 원인을 판정한다.

## 3. 승인

승인 질문은 다른 컴퓨터와 따로 둔다. 질문과 묶음 이름에 보고의 「대상」 이름을 붙인다.
선택지마다 확보 예상량, 되돌릴 수 있는지, 관리자 권한이 필요한지를 적는다. 확인 필요 등급은 묶음 안에서도 항목별로 이름과 날짜를 보인다.

묶음 예: 안전한 도구 캐시, 다시 받을 수 있는 이미지, 휴지통, 관리자 권한 정리. 설정이 있으면 명시적 정리 명령이 있는 백업, 사람이 정하는 백업, 머지된 브랜치와 워크트리, 대화 기록, Hermes 세션을 더한다.

- **고르기 칸이 「하나씩」 인 이미지는 묶음으로 묻지 않는다.** 다시 받을 수 없을 수 있다고 알리고 이미지마다 고르게 한다.
- 유지 등급, 조사만 하는 저장소의 항목, 원인 수정 제안, 메모리 제안은 질문에 넣지 않는다. 5단계 보고에 둔다.
- **표에 없는 백업 용도는 용도마다 지울지와 보관 규칙 표에 올릴지를 함께 묻는다.** 설정에 보관 규칙 표가 없으면 지울지만 묻는다.
- **Hermes 세션은 출처별 묶음으로 묻는다.** 채팅 출처(discord)는 사람이 스레드에서 다시 이어 쓰는 대화일 수 있어 권장 묶음에서 빼고 따로 묻는다.

## 4. 실행

승인한 묶음의 명령만 돌리고 명령마다 종료 코드를 기록한다. 지우는 명령은 모두 dry-run 을 먼저 돌려 목록을 보인 뒤 `--apply` 를 붙인다.

**서버의 삭제는 `server_delete.ts` 로만 한다.** 승인 파일에 있는 항목만 받고, 서버와 설정이 조사 때와 같은지 확인하고, 잠금을 잡는다. ssh 로 `rm` 이나 `docker` 를 직접 돌리면 이 확인을 모두 건너뛴다.

목록은 배열에 담아 항목마다 인자 하나로 넘긴다. macOS 기본 zsh 는 따옴표 없는 `$VAR` 를 줄마다 나누지 않아 여러 줄이 인자 하나로 넘어간다.

`REFS` 는 승인한 이미지 줄(`$IMAGES` 의 `태그=이미지ID`), `PICKS` 는 승인한 출처 묶음의 Hermes 루트(`$HERMES` 의 `profile:세션`)다.
아래는 「묶음」 이미지를 담는다. 「하나씩」 이미지는 사용자가 고른 줄만 더하고, 고르지 않은 줄은 뺀다.

```bash
REFS=(); while IFS=$'\t' read -r grade item pick; do [ "$pick" = "묶음" ] && REFS+=("$item"); done < "$IMAGES"
PICKS=(); while IFS=$'\t' read -r source pick; do [ "$source" = "$SOURCE" ] && PICKS+=("$pick"); done < "$HERMES"
```

어느 서버에나 있는 것:

```bash
node "$SKILL_DIR/scripts/server_delete.ts" images --target "$TARGET" --clearance "$CLEAR" "${REFS[@]}"
node "$SKILL_DIR/scripts/server_delete.ts" images --target "$TARGET" --clearance "$CLEAR" --apply "${REFS[@]}"
node "$SKILL_DIR/scripts/server_delete.ts" trash --target "$TARGET" --clearance "$CLEAR" "$NAME"
node "$SKILL_DIR/scripts/server_delete.ts" cache --target "$TARGET" --clearance "$CLEAR" npm
```

설정에 적은 것:

```bash
node "$SKILL_DIR/scripts/server_delete.ts" backup --target "$TARGET" --clearance "$CLEAR" "$LABEL"
node "$SKILL_DIR/scripts/server_delete.ts" backup --target "$TARGET" --clearance "$CLEAR" --keep "$KEEP" "$LABEL"
node "$SKILL_DIR/scripts/server_delete.ts" branches --target "$TARGET" --clearance "$CLEAR" --survey "$GIT" --only merged
node "$SKILL_DIR/scripts/server_delete.ts" worktrees --target "$TARGET" --clearance "$CLEAR" --survey "$GIT" "$WT"
node "$SKILL_DIR/scripts/server_delete.ts" sessions --target "$TARGET" --clearance "$CLEAR" --survey "$ORPHANS" --older-than-days "$DAYS"
node "$SKILL_DIR/scripts/server_delete.ts" hermes --target "$TARGET" --clearance "$CLEAR" "${PICKS[@]}"
node "$SKILL_DIR/scripts/server_delete.ts" cache --target "$TARGET" --clearance "$CLEAR" pnpm
```

- `$LABEL`: 백업 용도 하나
- `$KEEP`: 그 용도의 판정 칸이 보인 남길 개수. 명시적 정리 백업은 꼭 넘긴다
- `$WT`: 워크트리 경로
- `$NAME`: 휴지통 항목
- `$DAYS`: 사용자가 정한 기준 일수
- `$SOURCE`: 승인한 출처

결과는 이렇게 읽는다.

- 종료 코드 5 는 확인에서 막힌 것이다. 이유를 보고 0단계부터 다시 돌린다. 승인도 다시 받는다.
- `<owner> 가 소유한다(owned_paths)` 로 거부하면, 조사 뒤 링크가 바뀌어 지킬 경로가 그 자리를 거치게 된 것이다. 백업과 워크트리는 그 항목만, 캐시와 휴지통은 고른 것을 모두 남긴다.
- `지킬 경로가 어디를 거치는지 확인하지 못했다` 로 거부하면 [서버 설정 파일](server-config.md#지킬-것)의 방법대로 고치고 0단계부터 다시 돌린다.
- `정리할 자리가 실제로 어디인지 확인하지 못했다` 로 거부하면, 알린 자리에서 이어지는 링크와 볼 권한을 확인한다.
- 75, 76, 77 은 잠금을 얻지 못한 것이다. 아무것도 지우지 않았다. 75 는 배포, 76 은 다른 정리가 돌고 있다.
- 255 는 접속 실패, 78 은 조사한 서버가 아닌 곳에 접속한 것이다. 아무것도 지우지 않았다. 이 서버의 단계를 멈추고 「실패 처리」 로 간다.
- `남김 <항목>: <이유>` 는 조사 뒤 달라졌거나 확인하지 못해 지우지 않은 것이다. 실패가 아니다. 워크트리의 `git 이 무시하는 설정 파일이 있다(...)` 와 `다른 git 저장소가 들어 있다: ...` 는 이름과 경로를 보고에 옮기고 사용자가 정하게 한다.
- `멈춤:` 은 지우는 중에 연결이 끊겼거나 15분을 넘긴 것이다. 마지막 항목은 결과를 모른다. 0단계부터 다시 조사한다.
- 브랜치 분류와 `PR 확인 필요(-D)` 판정은 맥과 같다(`git-and-sessions.md` 의 「브랜치」). 점검은 `remote.ts --target "$TARGET" --input "$GIT" check_pr_branches.ts "$GIT"` 로 서버에서 돌린다.
- Hermes 는 조사 뒤 연결됐거나 최근 활동한 트리를 `건너뜀` 으로 남긴다. 출력의 「연결된 세션 N개가 모두 남음」 과 `세션 DB 크기 <profile>` 줄을 보고에 옮긴다. 세션을 지워도 DB 파일은 줄지 않는다. 공간 회수(`hermes sessions optimize`)는 Hermes 를 멈춰야 해서 스킬이 돌리지 않는다.

### 관리자 권한 명령 넘기기

**관리자 권한이 필요한 명령은 직접 돌리지 않는다.** root 로 접속했어도 같다.
`server_classify.ts` 의 「관리자 권한이 필요한 정리」 절에 나온 줄을 사용자에게 넘겨 사용자의 터미널에서 돌리게 하고, 사용자가 붙인 출력으로 결과를 확인한다.
대화창의 `!` 로 돌리게 하지 않는다. 그 셸에는 TTY 가 없어 sudo 가 비밀번호를 받지 못한다.

## 5. 재측정과 보고

```bash
node "$SKILL_DIR/scripts/server_survey.ts" "$TARGET" --json-out "$SURVEY.after" --no-fetch --no-check-prs --no-disk-tree
node "$SKILL_DIR/scripts/server_classify.ts" "$SURVEY.after" --target "$TARGET"
```

1단계의 수치와 같은 항목을 대상 이름을 적은 정리 전후 표로 보고한다. 다른 컴퓨터의 표와 합치지 않는다.
보고에 따로 적는 것:

- 메모리와 스왑: 진단 수치와 제안. 스킬은 컨테이너 재시작이나 한도 변경을 하지 않는다
- 권한이 없어 재지 못한 폴더, 건너뛴 항목과 이유
- 「지킬 경로가 서버에 없다」 로 나온 경로. 설정의 오타일 수 있다
- 「지킬 경로가 어디를 거치는지 확인하지 못했다」 로 나온 경로. 고칠 때까지 통째로 지우는 자리가 모두 남는다
- 원인 수정 제안: 2단계에서 `원인:` 으로 판정한 것, 빌드 스크립트가 남긴 워크트리
- 표에 올릴 용도: 남기기로 하고 보관 규칙 표에 올리기로 한 백업 용도
- Hermes: 지운 루트 수, 「연결된 세션이 모두 남음」 줄
- 사용자가 직접 할 일: 넘긴 관리자 권한 명령 가운데 결과를 받지 못한 것, journal 상한처럼 설정으로 막아야 하는 것, 「Hermes 를 멈춘 점검 시간에 profile 마다 `hermes sessions optimize` 를 돌린다」 와 세션을 지운 DB 의 지금 크기

## 실패 처리

접속하지 못했거나, 조사가 실패했거나, 실행이 막혔으면 **그 서버는 아무것도 지우지 않는다.**
함께 지정한 다른 컴퓨터는 끝까지 정리한다. 보고에 조사하지 못했거나 막힌 서버와 원인, 고칠 곳을 적는다.

| 원인 | 고칠 곳 |
| --- | --- |
| 설정 형식 오류 | 출력에 나온 파일과 항목. 모르는 항목 이름은 오타다. 항목의 뜻은 [서버 설정 파일](server-config.md)에 있다 |
| 설정 블록이 하나가 아님 | 출력에 나온 두 줄을 비교해 지금 쓰는 설정의 ` ```json ` 블록만 남긴다. 어느 것인지 모르면 사용자에게 묻는다 |
| 어느 서버의 설정인지 모름 | 이 서버의 설정이면 그 파일의 `aliases` 에 접속한 이름을 더한다. 다른 서버의 설정이면 그 서버에 한 번 접속해 `known_hosts` 에 키를 남긴다 |
| 설정 파일 없음 | 개인 오버레이의 `서버 설정: <경로>` 줄과 그 파일 |
| 설정인지 확인하지 못한 곳 | 설정이면 `서버 설정: <경로>` 한 줄로 새로 적는다. 경로는 `/` 나 `~/` 로 시작한다. 아니면 줄을 지우거나, 알린 글자와 파일 이름, 경로를 뺀다 |
| 깨졌거나 보이지 않는 글자 | 출력에 나온 파일의 줄. UTF-8 로 다시 저장하거나 그 글자를 지운다. 폴더 이름에 정말 있는 글자면 `\u200b` 처럼 적는다 |
| 보관 규칙 표를 읽지 못함 | 설정의 `backup.rules` 와 `backup.section`. 출력에 줄 번호가 있으면 출력의 안내대로 고치고, 규칙 줄은 절 안에 남긴다 |
| 백업 루트 아래에 다른 용도의 폴더가 있음 | 출력에 나온 설정의 경로. 백업 폴더를 거치지 않는 실제 경로로 적는다. 정말 백업 폴더 안에 있으면 그 폴더를 밖으로 옮길지 사용자에게 묻는다 |
| 어디를 거치는지 알 수 없는 경로 | 출력에 나온 설정의 경로. 서로를 가리키거나 UTF-8 이 아닌 이름을 가리키는 링크는 서버에서 고친다. 볼 권한이 없으면 볼 권한을 준다. `owned_paths` 만 볼 수 있는 상위 폴더까지 적어도 된다 |
| 접속 실패 | ssh 설정(`~/.ssh/config` 의 접속 이름), 서버 전원과 네트워크 |
| 잠금 | 서버에 util-linux 의 `flock` 과 `timeout` 이 있는지. 없으면 조사만 된다 |
| 조사 실패 | 「실행 차단」 절의 범주와 원인. 고친 뒤 0단계부터 다시 돈다 |

`lock`, `checkout`, `hermes.data`, `repos` 의 경로는 상위 폴더로 바꿔 적지 않는다. `lock` 에 상위 폴더를 적으면 배포와 다른 대상을 잠그고도 잠금을 잡은 것으로 본다.
