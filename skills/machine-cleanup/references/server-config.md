# 리눅스 서버 설정 파일

리눅스 서버에서 백업, git 저장소, 대화 기록까지 정리하거나, 지우면 안 되는 자리를 지키려고 할 때 만든다.
설정 파일이 없어도 조사와 기본 정리는 된다. npm 과 apt 캐시, journal, 휴지통, 쓰지 않는 Docker 이미지가 그 대상이다.

항목을 검사하는 코드는 `scripts/lib/server_config.ts` 이고, 항목의 뜻과 예는 이 문서가 소유한다.

## 만드는 순서

예의 이름과 주소는 모두 가짜다. 접속 이름이 `web-1` 인 서버를 정리한다고 하자.

1. 설정 파일을 만든다. 서버가 아니라 스킬을 실행하는 컴퓨터에 둔다. 자리는 자유이고, 여기서는 `~/.claude/servers/web-1.md` 로 한다. 서버 경로가 들어 있으므로 공개 저장소에는 두지 않는다.
2. 파일에 아래 꼴로 `host` 와 필요한 항목만 적는다.

   ````markdown
   # web-1 정리 설정

   ```json
   {
     "host": "web-1",
     "backup": { "root": "/srv/backup" }
   }
   ```
   ````

3. 개인 오버레이 `~/.claude/overlays/machine-cleanup.md` 에 그 파일을 가리키는 줄을 더한다. 오버레이가 없으면 이 줄만 든 파일을 새로 만든다. 서버가 여럿이면 설정 파일도 이 줄도 서버마다 하나씩 둔다.

   ```text
   서버 설정: ~/.claude/servers/web-1.md
   ```

4. 대상을 확인한다. `$SKILL_DIR` 은 이 스킬의 폴더, `$TARGET` 은 결과를 쓸 임시 파일 경로다. 서버의 파일은 바뀌지 않는다.

   ```bash
   node "$SKILL_DIR/scripts/server_target.ts" --host web-1 --json-out "$TARGET"
   ```

종료 코드 0 과 함께 `설정 <파일 경로>` 줄이 나오면 맞게 적은 것이다. `설정 없음` 이 나오면 오버레이의 줄과 `host` 를 다시 본다.

종료 코드 3 이면 출력에 고칠 파일과 항목이 나온다. 원인별로 고칠 곳은 [실패 처리](linux.md#실패-처리)에 있다.

## 파일을 쓰는 규칙

- 설정은 여는 줄이 정확히 ` ```json ` 이고 줄 맨 앞에서 시작하는 코드 블록 **하나**에 적는다. JSON 이라 주석과 끝의 쉼표는 쓸 수 없다.
- 그 블록 밖에는 JSON 을 적지 않는다. 옛 설정이나 예시가 남아 있으면 어느 것이 설정인지 몰라, 그 줄을 알리고 아무것도 지우지 않는다.
- 블록 밖의 설명은 자유롭게 쓴다. 항목 이름은 `"host":` 처럼 따옴표와 콜론을 붙이지 말고 백틱으로 감싼다.
- 모르는 항목 이름은 오류다. 오타로 빠진 항목이 지키던 것을 지우지 않게 하려는 것이다.
- 경로는 `/` 나 `~/` 로 시작한다. `~/` 는 서버에 접속한 사용자의 홈이다.

## 항목

`host` 만 꼭 적는다. 적지 않은 항목은 조사와 정리에서 빠진다.

"Node 필요" 인 항목은 서버에 Node 24 이상이 있어야 조사한다. 대화 기록은 적을 항목이 없고, 설정 파일과 서버의 Node 가 있으면 조사한다.

| 항목 | 뜻 | Node 필요 |
| --- | --- | --- |
| `host` | `ssh` 로 접속하는 이름이나 주소 | |
| `aliases` | 같은 서버를 가리키는 다른 접속 이름과 주소의 목록 | |
| `owned_paths` | 지우지 않을 폴더의 목록 | |
| `owned_images` | 지우지 않을 Docker 이미지의 목록 | |
| `backup` | 백업 폴더. 바로 아래 폴더 하나를 백업 용도 하나로 본다 | 예 |
| `repos` | 머지된 브랜치와 끝난 워크트리를 정리할 git 저장소의 목록 | 예 |
| `checkout` | 서버를 배포하는 설정 저장소의 폴더. 상대 경로로 적은 값의 기준이다 | |
| `configured_images` | 배포 설정이 가리켜 지우면 안 되는 이미지를 찾을 파일. `checkout` 도 적어야 한다 | 예 |
| `lock` | 배포 스크립트가 `flock` 으로 잡는 파일. 정리도 함께 잡아 배포와 겹치지 않는다 | |
| `daily_prune` | 서버의 자동 정리가 매일 도는 시각. `"03:00"` 꼴이고 서버 시간대다 | |
| `hermes` | Hermes 에이전트의 세션 정리 | 예 |

처음에는 `host` 와 `owned_paths` 만 적고, 조사 결과를 보며 하나씩 더하는 편이 쉽다.

### 지킬 것

`owned_paths` 와 `owned_images` 의 `owner` 는 누가 관리하는지 적는 글이다. 보고에 "`<owner>` 가 소유한다" 로 나온다.

- `owned_paths` 는 항목마다 `path` 와 `owner` 를 적는다. 그 폴더와 하위 폴더를 지키고, 그 폴더가 든 상위 폴더도 통째로 지우지 않는다.
- `owned_images` 는 항목마다 `pattern` 과 `owner` 를 적는다. `pattern` 의 `*` 는 아무 글자와 맞고, 저장소 이름(`shop/api`)이나 태그까지 붙은 이름(`shop/api:1.2`)과 비교한다.
- `owned_images` 의 `keep` 은 선택이며, 자동 정리가 남기기로 한 개수다. 이보다 많이 남으면 보고가 알린다. 정리가 놓친 것인지는 `daily_prune` 이 있어야 판정한다.

### 백업

`backup` 의 `root` 는 백업 폴더다. `/srv` 같은 시스템 폴더나 홈 폴더 자체는 적을 수 없다.

`rules` 는 보관 규칙 표가 든 서버의 Markdown 문서이고, 상대 경로면 `checkout` 기준이다. `section` 은 그 문서에서 표가 있는 `##` 제목의 글이다. 둘은 함께 적고, 표가 없으면 둘 다 뺀다.

표의 첫 칸은 백틱으로 감싼 `용도/`, 마지막 칸은 보관 규칙이며 칸은 넷 이상이다. 용도의 `{서비스}` 같은 자리는 아무 이름과 맞는다.

```markdown
## 백업

| 용도 | 담는 것 | 만드는 것 | 보관 |
| --- | --- | --- | --- |
| `db/` | 데이터베이스 덤프 | 매일 도는 백업 | 매일 정리가 최신 7개 |
| `release/` | 이전 배포본 | 배포 스크립트 | 명시적 정리로 최신 3개 |
| `upgrade-{서비스}/` | 업그레이드 전 사본 | 사람 | 사람이 지운다 |
```

보관 칸의 `명시적 정리`, `최신 N개`, `사람이`, `매일 정리` 같은 말이 등급을 정한다. 뜻은 [백업 루트](linux-targets.md#백업-루트)에 있다.

표는 `##` 제목 바로 아래에 둔다. 절은 어느 단계든 다음 제목에서 끝난다. 하위 제목 아래에 규칙이 더 있으면 표를 읽지 못한 것으로 보고 그 서버에서는 아무것도 지우지 않는다.

### git 저장소

`repos` 는 항목마다 `path` 만 꼭 적는다. 나머지 두 항목은 선택이다.

- `survey_only` 를 `true` 로 적으면 조사만 하고 지우지 않는다.
- `build_worktrees` 는 빌드 스크립트가 만드는 워크트리의 경로 목록이다. `*` 를 쓸 수 있고, 남아 있으면 원인 수정 제안으로 보고한다.

### 배포가 쓰는 이미지

`configured_images` 는 컨테이너가 없어도 배포 설정이 가리키는 이미지를 지킨다. 안의 네 항목은 모두 선택이다.

- `compose`, `dockerfile`, `settings` 는 `checkout` 기준 파일 경로의 목록이다. `*` 는 폴더나 파일 이름 한 마디와 맞는다. 차례로 `image:` 줄, `FROM` 줄, JSON 의 `image` 값을 읽는다.
- `content_tags` 는 파일 내용의 SHA-256 앞자리를 태그로 쓰는 이미지다. `name` 은 이미지 이름, `files` 는 해시할 파일을 순서대로 적은 목록, `length` 는 태그의 글자 수다.

맞는 파일이 하나도 없는 경로가 있으면 조사 실패로 보고 그 서버에서는 아무것도 지우지 않는다.

### Hermes 세션

`hermes` 의 `delete` 와 `linked` 는 서버에서 돌릴 명령을 낱말마다 나눈 목록이다. 셸을 거치지 않아 `~` 와 `*` 는 풀리지 않는다.

- `data` 는 Hermes 데이터 폴더다.
- `delete` 는 세션 하나를 지우는 명령이다. `{session}` 낱말을 꼭 넣고, 프로필을 받는 명령이면 `{profile}` 낱말도 넣는다.
- `linked` 는 다른 화면에 연결돼 지우면 안 되는 세션의 id 를 출력하는 명령이다.
- `container` 는 선택이며 읽는 사람을 위한 기록이다. 스크립트는 쓰지 않는다.

## 모두 적은 예

필요한 항목만 골라 쓴다. 서버에 없는 파일이나 명령을 적은 채로 두면 조사가 실패한다.

```json
{
  "host": "web-1",
  "aliases": ["web-1.example.com", "192.0.2.10"],
  "checkout": "~/infra",
  "lock": "~/infra/deploy.lock",
  "daily_prune": "03:00",
  "owned_paths": [{ "path": "~/ci/logs", "owner": "CI 실행 스크립트" }],
  "owned_images": [{ "pattern": "shop/api-backup*", "owner": "매일 도는 정리", "keep": 2 }],
  "backup": { "root": "/srv/backup", "rules": "docs/backup.md", "section": "백업" },
  "repos": [
    { "path": "~/infra", "survey_only": true },
    { "path": "~/shop", "build_worktrees": ["~/shop-build-*"] }
  ],
  "configured_images": {
    "compose": ["services/*/compose.yaml"],
    "dockerfile": ["services/*/Dockerfile"],
    "settings": ["services/*/settings.json"],
    "content_tags": [{ "name": "shop/runner", "files": ["runner/Dockerfile", "runner/setup.sh"], "length": 12 }]
  },
  "hermes": {
    "container": "hermes",
    "data": "~/.hermes",
    "delete": ["delete-session", "{profile}", "{session}"],
    "linked": ["list-linked-sessions"]
  }
}
```
