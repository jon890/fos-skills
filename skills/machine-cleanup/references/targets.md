# 정리 후보

후보마다 등급, 명령, 이유를 적는다. 등급은 안전(승인 뒤 바로 실행), 확인 필요(내용을 열어 보거나 사용자가 정한다), 유지다.
`$VAR` 는 후보의 경로나 이름으로 채운다.

## 스왑과 재부팅

| 대상 | 등급 | 처리 | 이유 |
| --- | --- | --- | --- |
| 스왑 | 해당 없음 | 직접 지우지 않는다 | 상주 메모리를 줄이면 줄고, 재부팅하면 스왑 파일이 비워진다. 오래 켜 둔 머신이면 재부팅을 마지막 단계로 권한다 |
| `/private/var/folders` 임시 파일 | 해당 없음 | 재부팅 때 정리된다 | 직접 지우지 않는다 |
| 보안 에이전트(Broadcom 시스템 확장 등) | 유지 | 건드리지 않는다 | CPU 를 써도 보안 정책이 소유한다 |

`sudo` 가 없을 수 있다. `sudo -n true` 로 먼저 보고, 없으면 시스템 영역 정리는 사용자 몫으로 넘긴다.

## 설치된 앱

`survey_system.ts` 의 "설치된 앱" 절에서 사용하지 않는 앱을 고른다. 개인 오버레이에서 제외한 앱은 후보에서 뺀다.
현재 사용자 소유이고 `/Applications` 에 쓰기와 진입 권한이 있으면 "이동 가능"으로 표시한다. root 소유 앱, 다른 사용자 소유 앱, 소유자나 상위 폴더 권한을 확인하지 못한 앱은 "직접 지워야 함"으로 표시한다.

- 승인 질문은 "이동 가능" 후보 가운데 종료한 앱만 대상으로 한다. 앱마다 경로와 크기를 적고 휴지통에서 복원할 수 있다고 안내한다.
- "직접 지워야 함" 후보는 승인 선택지 아래에 경로, 크기, 소유자와 함께 보여 준다. 마지막 보고의 "사용자가 직접 할 일"에도 같은 값을 적고 Finder에서 휴지통으로 옮기거나, 인증을 요구하면 관리자 권한으로 직접 처리하도록 안내한다.
- 실행 단계는 "직접 지워야 함" 표시가 붙은 앱을 건너뛴다. 승인한 앱은 실행 직전에 소유자와 상위 폴더 권한을 다시 확인하고 휴지통으로 옮긴다. 권한이 달라졌으면 직접 지울 항목으로 보고한다. `sudo` 로 옮기거나 지우지 않는다.

## 앱 캐시

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| 실행 중인 앱의 캐시(IntelliJ, Chrome, 브라우저 앱) | 유지 | 인덱스가 깨지거나 앱이 비정상 동작한다. 앱을 닫은 뒤에만 지운다 |
| 설치본이 없는 이전 버전 디렉터리(`JetBrains/DataGrip2025.3` 등) | 안전 | 실행 중인 앱이 쓰지 않는다 |
| `*.ShipIt`, `*-updater` | 대기 표시가 없을 때만 안전, 있으면 유지 | 업데이트 설치 파일 캐시다. `survey_system.ts` 의 「업데이트 캐시」 절이 디렉터리마다 크기와 대기 표시(`pending`, `update.zip`, `update-info.json`)를 보인다. 표시가 있으면 아직 설치하지 않은 업데이트라 지우면 그 업데이트가 사라진다. 앱이 업데이트를 설치한 뒤에 지운다 |
| `~/Library/Application Support/Claude/vm_bundles` | 확인 필요 | Claude 데스크톱 Cowork VM 이미지다. 앱 본체가 꺼져 있을 때만 지운다. `chrome-native-host` 와 `crashpad_handler` 만 떠 있으면 본체는 꺼진 것이다. 다시 쓰면 앱이 받는다 |
| `~/.codex/.tmp/marketplaces/.staging/marketplace-upgrade-*` | 하루 지난 것은 안전 | codex 플러그인 업그레이드 임시 사본이다. `~/.codex/.tmp` 전체를 임시 파일로 보지 않는다 |

## 큰 영역 후보

`survey_system.ts` 가 절로 보이는 후보다. 모두 확인 필요 등급이고, 되살릴 수 있는지와 확보량을 승인 질문에 적는다.
`$RELEASE` 는 지울 Codex 릴리스 디렉터리, `$TOOL` 과 `$VERSION` 은 사용자가 고른 mise 도구와 버전, `$DIR` 은 지울 `~/.cache` 하위 디렉터리다.

| 대상 | 등급 | 지우는 조건 | 이유 |
| --- | --- | --- | --- |
| `~/.codex/packages/standalone/releases/*` 이전 버전 | 확인 필요 | `current` 가 가리키는 버전과 명령줄에 그 경로가 든 프로세스가 있는 버전은 남긴다 | 실행 중인 codex 가 Orca 계정 디렉터리 같은 다른 경로를 쓸 수 있다. 「Codex 이전 버전」 절의 `current`, `실행중` 표시를 따른다 |
| `~/Library/Application Support/Cursor/snapshots` | 확인 필요 | 절이 「Cursor 실행 중: 아니오」 라고 할 때만 | Cursor 가 켜져 있으면 쓰는 중일 수 있다 |
| mise 가 지울 수 있다고 본 버전 | 확인 필요 | 사용자가 고른 도구만. 절에서 `실행중` 표시가 붙은 버전은 남긴다 | `mise prune` 은 사용자가 고르지 않은 도구까지 지우므로 돌리지 않는다. 실행 중인 프로세스가 쓰는 버전을 지우면 그 프로세스가 깨진다 |
| 오래된 `~/.cache` 하위 디렉터리 | 확인 필요 | 절의 「프로세스 없음」 이고 마지막 수정이 사용자가 정한 기준보다 오래됐을 때만 | 프로세스 확인은 명령줄에 그 경로가 있는지만 보므로 열린 파일은 못 잡는다 |

변수가 비면 `${VAR:?}` 형식은 셸이 오류로 멈춰 `rm -rf /` 가 되지 않는다. Claude Code 의 삭제 안전 검사도 이 형식은 막지 않는다.

```bash
rm -rf "${RELEASE:?}"
mise uninstall "$TOOL@$VERSION"
rm -rf "${HOME:?}/Library/Application Support/Cursor/snapshots"
rm -rf "${DIR:?}"
```

## 휴지통

| 경로 | 등급 | 정리 |
| --- | --- | --- |
| `~/.Trash` | 확인 필요 | 승인 질문에 「로컬 스냅샷과 휴지통」 절의 크기와 맨 위 항목 수를 적고, 승인 뒤 조사 때 남긴 목록의 항목만 `delete_trash.ts` 로 지운다(아래 명령). 되돌릴 수 없고 사용자가 안의 내용을 모를 수 있다. 절이 orch 사본 폴더(`orch-cleanup-*`, `orch-feedback`, `orch-study-*`)를 보이면 폴더마다 크기와 마지막 수정 시각을 함께 적고, 지우면 정리한 지시서와 개선 후보 원본을 되살릴 수 없다고 알린다 |

`$TRASH` 는 `survey_system.ts --trash-json-out "$TRASH"` 가 쓴 목록 파일이다. 사용자가 승인한 것은 조사 때 본 항목이라, 승인 뒤에 휴지통에 들어온 항목은 지우지 않는다(`find ~/.Trash ... -exec rm` 으로 통째로 비우면 조사 14개, 지울 때 17개처럼 본 적 없는 항목까지 지운다).
`delete_trash.ts` 는 지우기 직전에 항목마다 기준 폴더가 이 맥의 `~/.Trash` 바로 아래인지, 항목이 아직 있는지, 수정 시각이 조사 때와 같은지 다시 확인하고 하나라도 다르면 남긴다. 목록에 없어 건드리지 않은 항목은 개수를 보인다.
기본은 dry-run 이고 `--apply` 일 때만 지운다. 실패가 있으면 종료 코드가 1 이다.

```bash
node "$SKILL_DIR/scripts/survey_system.ts" --trash-json-out "$TRASH"
node "$SKILL_DIR/scripts/delete_trash.ts" "$TRASH"             # dry-run
node "$SKILL_DIR/scripts/delete_trash.ts" "$TRASH" --apply
```

## 도구 캐시 명령

| 대상 | 등급 | 명령 |
| --- | --- | --- |
| npm | 안전 | `npm cache clean --force` |
| Homebrew | 안전 | `brew cleanup --prune=all` |
| uv | 안전 | `uv cache clean` |
| pip | 안전 | `pip3 cache purge` |
| pnpm | 안전 | `pnpm store prune` |
| Docker 빌드 캐시 | 안전 | `docker_cleanup.ts builder-prune` (승인한 런타임마다. 아래 「Docker」 참고) |
| bun | 안전 | `pgrep -fl 'bun install'` 로 설치 중인 bun 이 없는지 본 뒤 `rm -rf "${HOME:?}/.bun/install/cache"` |

**`npm cache clean --force` 는 `~/.npm/_cacache` 만 비운다.** `~/.npm/_npx` 는 그대로라 종료 코드 0 이어도 확보량이 0 일 수 있다. 확보량은 `~/.npm` 합계가 아니라 `_cacache` 크기로 약속한다.

**`bun pm cache rm` 은 프로젝트 밖에서 아무것도 지우지 않는다.** 「Run "bun init"」 만 내고 종료 코드 0 으로 끝난다. 폴더를 지워서 비운다.

**`pnpm store prune` 은 참조되지 않는 패키지만 지운다.** store 대부분이 프로젝트에서 쓰이면 거의 줄지 않는다. 큰 확보량을 약속하지 않는다.

## Node 컴파일 캐시

Node 가 `NODE_COMPILE_CACHE` 로 `~/.cache/fos-skills/node-compile-cache` 에 남기는 컴파일 캐시다. 버전마다 폴더가 생기고, 옛 버전 폴더는 그 node 를 더 쓰지 않아도 남는다. `survey_system.ts` 의 도구 캐시 절이 이 디렉터리 크기를 보인다.

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| 실행 중인 node 가 쓰는 폴더 | 유지 | `module.getCompileCacheDir()` 가 가리키는 폴더다. 지금 도는 node 가 읽고, 프로세스가 끝날 때 다시 쓴다 |
| 그 디렉터리 바로 아래의 다른 폴더 | 안전 | 다른 node 버전이 남긴 캐시다. 지우면 그 버전을 다시 쓸 때 캐시를 다시 만든다 |

`$CACHE` 는 캐시 디렉터리고, `$KEEP` 은 이 명령을 돌리는 `node` 가 쓰는 폴더다. 디스크에 쌓이는 꼴은 node 구현 세부라 폴더 이름을 맞추지 않고, 실행 중인 node 에게 경로를 물어 그 폴더만 남긴다. `KEEP` 이 비어 있거나 `$CACHE` 바로 아래가 아니면 아무것도 지우지 않는다. 다른 버전의 node 가 실행 중이면 그 바이너리로 `KEEP` 을 구해 같은 방식으로 제외한 뒤에 지운다.

첫 명령은 지울 폴더만 보인다. 승인 뒤에 둘째 명령을 돌린다.

```bash
CACHE="${HOME:?}/.cache/fos-skills/node-compile-cache"
KEEP="$(NODE_COMPILE_CACHE="$CACHE" node -p "require('node:module').getCompileCacheDir()")"
[ -n "$KEEP" ] && [ "$(dirname "$KEEP")" = "$CACHE" ] || { printf '%s\n' "실행 중인 node 의 컴파일 캐시 폴더를 정하지 못했다. 아무것도 지우지 않았다." >&2; exit 1; }
find "$CACHE" -mindepth 1 -maxdepth 1 -type d -print | while IFS= read -r dir; do
  [ "$dir" = "$KEEP" ] && continue
  printf '%s\n' "$dir"
done
```

```bash
CACHE="${HOME:?}/.cache/fos-skills/node-compile-cache"
KEEP="$(NODE_COMPILE_CACHE="$CACHE" node -p "require('node:module').getCompileCacheDir()")"
[ -n "$KEEP" ] && [ "$(dirname "$KEEP")" = "$CACHE" ] || { printf '%s\n' "실행 중인 node 의 컴파일 캐시 폴더를 정하지 못했다. 아무것도 지우지 않았다." >&2; exit 1; }
find "$CACHE" -mindepth 1 -maxdepth 1 -type d -print | while IFS= read -r dir; do
  [ "$dir" = "$KEEP" ] && continue
  rm -rf "${dir:?}"
done
```

## npx 캐시

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| `~/.npm/_npx` | 확인 필요 | npx 로 띄운 MCP 서버 같은 실행 중 프로세스가 그 디렉터리를 쓴다 |

30일 지난 하위 디렉터리만, 그 경로를 쓰는 프로세스가 없는지 확인한 뒤 지운다.
`$DAYS` 는 사용자가 정한 기준 일수이고, `$DIR` 는 위 `find` 가 보인 하위 디렉터리다.

```bash
find ~/.npm/_npx -mindepth 1 -maxdepth 1 -type d -mtime +"$DAYS"
pgrep -fl _npx
rm -rf "${DIR:?}"
```

`pgrep` 이 그 디렉터리를 쓰는 프로세스를 보이면 그 디렉터리는 남긴다.

## Docker

런타임이 하나가 아닐 수 있다. 런타임마다 다른 값(소켓, context, VM 디스크 파일, 켜는 명령, 회수 방법)은 `references/runtimes.md` 의 표가 소유한다. 이 절은 런타임과 무관한 정리 절차만 적는다.
`$RUNTIME` 은 승인한 런타임의 id 이고 `survey_docker.ts` 출력의 `## 런타임 ...` 에 보인다. 삭제 명령은 스크립트가 그 런타임의 context 를 지정해 보내므로 사용자의 현재 context 는 바뀌지 않는다.
이 맥 밖의 엔진(ssh·tcp)은 정리하지 않는다. `delete_volumes.ts` 와 `docker_cleanup.ts` 는 그런 엔드포인트면 dry-run 도 --apply 도 종료 코드 5 로 거부한다.

- **prune 해도 호스트 디스크는 바로 늘지 않을 수 있다.** VM 디스크 파일이 그대로면 `scripts/runtime_reclaim.ts` 로 회수해야 반영된다. 런타임마다 회수 방법이 다르고, 어떤 런타임은 디스크 파일을 스스로 줄이므로 `runtime_reclaim.ts` 는 전후 크기만 보고한다(`references/runtimes.md`).
  **volume 을 지운 직후 이어서 돌리면 회수가 덜 될 수 있다.** 재시도와 시간 상한, 종료 코드는 `runtimes.md` 의 `fstrim` 절이 소유한다.

```bash
node "$SKILL_DIR/scripts/runtime_reclaim.ts" "$RUNTIMES" --runtime "$RUNTIME"
```
- **익명 volume(이름이 64자리 hex)은 대개 컨테이너를 지울 때 남은 테스트 DB 데이터다.** `scripts/docker_volumes.ts` 가 dangling 인 것을 골라 생성 시각과 크기를 붙이고, 후보 합계를 낸다.
  **`docker volume prune` 을 쓰지 않는다.** 정리 도중 다른 세션이 시작한 테스트의 volume 까지 지울 수 있다.
  기본 등급은 확인 필요다. `--peek all` 로 후보의 최상위 항목을 열어 내용 종류를 붙이고 등급을 정한다. `postgres`(`PG_VERSION`)와 `mysql`(`ibdata1`, `#innodb_redo`, `mysql`, `auto.cnf`) 같은 테스트 DB 데이터는 안전에 가깝다.
  `other` 는 에이전트 홈(`SOUL.md`, `auth.json`)이나 SQLite 파일(`gersang.db`)일 수 있어 테스트 DB 와 따로 묻는다.
  조사 때 열어 본 volume 만 `delete_volumes.ts` 로 지운다. 이름마다 `docker volume rm` 을 따로 부르고, 열지 않은 volume 과 최근 volume 은 건드리지 않는다. 기본 `--kind` 는 `postgres`, `mysql` 이고 `other` 는 승인 뒤 `--kind other` 로만 지운다.
  스크립트는 기준 시간(기본 24시간) 안에 생긴 volume 을 후보에서 빼 "최근" 으로 따로 보이고, ryuk 가 떠 있으면 경고한다. 경고가 나면 다른 세션이 테스트 중이니 지우기 전에 사용자에게 알린다.
  `survey_docker.ts` 가 런타임마다 `volumes-<런타임 id 조각>-<해시>.json` 을 쓰고 `volume 조사 파일:` 경로로 알린다. `delete_volumes.ts` 는 그 파일에 적힌 context 의 엔진에만 지우므로, 조사한 런타임과 지우는 런타임이 어긋나지 않는다.

`$VOLUMES` 는 승인한 런타임의 `volume 조사 파일:` 경로다.

```bash
node "$SKILL_DIR/scripts/survey_docker.ts" "$RUNTIMES" --out-dir "$DOCKER_DIR"
node "$SKILL_DIR/scripts/delete_volumes.ts" "$VOLUMES"                    # dry-run
node "$SKILL_DIR/scripts/delete_volumes.ts" "$VOLUMES" --apply            # 테스트 DB
node "$SKILL_DIR/scripts/delete_volumes.ts" "$VOLUMES" --apply --kind other   # 따로 승인받은 other
```
- 이미지는 `scripts/docker_images.ts` 가 사용 중, 미사용, 최근 생성으로 나눈다(`survey_docker.ts` 가 런타임마다 돌린다).
- `survey_docker.ts` 는 런타임마다 이미지 조사 결과도 `images-<런타임 id 조각>-<해시>.json` 에 쓰고 `이미지 조사 파일:` 경로로 알린다.
  승인받은 분류(대개 `미사용`)를 통째로 지울 때는 이 파일과 분류를 `docker_cleanup.ts rmi` 에 넘긴다. 두 분류를 함께 승인받았으면 `--class` 를 거듭 준다. 사용자에게 보인 목록과 지우는 목록이 한 번의 조사에서 나온다. 출력의 `rmi=` 값을 옮겨 적지 않는다.
  파일의 context 가 `--runtime` 의 context 와 다르면 입력 오류로 거부한다. `사용 중` 분류는 받지 않는다.
- 분류 가운데 일부만 승인받았으면 그 이미지 줄 끝의 `rmi=` 값을 REF 로 넘긴다. `docker rmi` 는 이미지마다 따로 불린다. 옵션은 위치 인자 앞에 둔다. 값을 고르는 규칙은 `docker_images.ts` 머리 주석이 소유한다.
- 둘 다 dry-run 으로 먼저 보인 뒤 승인한 것만 `--apply` 로 지운다.
- 오래됐거나 같은 이미지의 이전 버전, `<none>` 태그는 안전에 가깝다. 최근 하루 안에 만든 로컬 테스트 이미지는 확인 필요다.
- 승인 질문에 이미지 확보량을 적을 때는 "최대" 로 적고 약속하지 않는다. 지우는 이미지가 남는 이미지와 레이어를 공유하면 실제 확보량이 훨씬 작다. 같은 이미지에 태그가 둘이면 dry-run 합계는 이미지 id 로 한 번만 센다. 호스트 디스크의 실제 확보는 `runtime_reclaim.ts` 뒤에 잰다.
- 확인용으로 받은 이미지(`alpine` 등)는 끝나고 지운다.

`$IMAGES` 는 승인한 런타임의 `이미지 조사 파일:` 경로이고, `$REF` 는 일부만 지울 때 그 이미지의 `rmi=` 값이다.

```bash
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --images-json "$IMAGES" --class 미사용 "$RUNTIMES" rmi            # dry-run
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply --images-json "$IMAGES" --class 미사용 "$RUNTIMES" rmi
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply --images-json "$IMAGES" --class 미사용 --class '확인 필요(최근 생성)' "$RUNTIMES" rmi   # 두 분류를 한 번에
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply "$RUNTIMES" rmi "$REF"           # 일부만 승인받았을 때
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply "$RUNTIMES" builder-prune
```

- `builder-prune` 은 빌드 캐시가 크면 오래 걸린다(38.7GB 에서 300초를 넘긴 실측이 있다). 시간 제한에 걸리면 스크립트가 `docker system df` 로 남은 빌드 캐시를 다시 읽어, 0B 면 성공으로 보인다. 시간 제한 값은 스크립트 머리 주석이 소유한다.

## Gradle

`survey_gradle.ts` 가 "삭제 후보" 로 낸 버전만 `~/.gradle/wrapper/dists`, `~/.gradle/caches`, `~/.gradle/daemon` 에서 지운다. 안전 등급이다.
사용처도 데몬도 없는 버전이므로 지워도 wrapper 가 필요할 때 다시 받는다.
버전 이름을 읽지 못한 `dists` 폴더는 후보에 올리지 않는다.
스크립트가 후보 경로를 한 줄에 하나씩 보이고 끝에 「승인 뒤 돌릴 명령」 으로 `rm -rf` 한 줄을 낸다. 사용자가 승인한 뒤 그 줄을 그대로 돌린다.
glob 반복문으로 바꿔 쓰지 않는다. 사용자가 승인한 목록과 실행 명령이 같아야 한다.

## 프로젝트 산출물

더 이상 쓰지 않는 프로젝트(`(deprecated)` 같은 표시)의 `node_modules`, `build`, `.gradle`, `.next` 는 소스를 남기고 지운다. 확인 필요 등급이고, 프로젝트 단위로 사용자에게 묻는다.
`$PROJECT` 는 사용자가 고른 프로젝트 경로다.

```bash
find "$PROJECT" -type d \( -name node_modules -o -name build -o -name .gradle -o -name .next \) -prune -exec rm -rf {} +
```

## 대화 기록과 계정

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| `~/.claude/projects`, `~/.codex/sessions`, `orca/codex-accounts/*/home/sessions` | 확인 필요 | 지우면 resume 할 수 없다. 기본 기준은 30일이다. 명령은 아래 「대화 기록 명령」 |
| 워크트리가 사라진 Claude 기록 폴더(`~/.claude/projects` 하위) | 확인 필요 | 안의 `cwd` 경로가 이미 없는 폴더다. 명령은 아래 「워크트리가 사라진 대화 기록 명령」. `harness-cleanup` 의 사용 기록 감사(`session_log.ts`)가 이 기록을 입력으로 읽으므로 지우면 감사 자료가 준다 |
| `orca/codex-accounts/*` 디렉터리 자체 | 유지 | 로그인 정보가 들어 있어 지우지 않는다. 그 안의 `home/sessions` 만 정리 대상이다 |
| `.orca-worktree-trash` | 유지 | Orca 가 관리한다 |
| 반복 helper 프로세스 | 확인 필요 | 절차는 `git-and-sessions.md`. 명령은 아래 「반복 helper 명령」 |

## 대화 기록 명령

`$LOG_DIR` 은 `survey_sessions.ts` 가 보인 디렉터리이고, `$DAYS` 는 사용자가 정한 기준 일수다.
지우기 전에 같은 `find` 를 `-delete` 없이 돌려 개수를 사용자에게 보인다.

```bash
find "$LOG_DIR" -type f -mtime +"$DAYS" | wc -l
find "$LOG_DIR" -type f -mtime +"$DAYS" -delete
find "$LOG_DIR" -type d -empty -delete
```

## 워크트리가 사라진 대화 기록 명령

`survey_sessions.ts` 의 「워크트리가 사라진 대화 기록」 절이 3일, 7일, 14일, 30일 넘은 묶음마다 개수와 크기를 보인다. 기준 일수는 사용자가 정한다.
승인 질문에 묶음별 개수와 크기를 그대로 보이고, `harness-cleanup` 감사 자료가 준다는 점을 적는다.
orch worker 워크트리가 머지 뒤 지워지면서 남은 기록이라 30일 기준 대화 기록 절보다 훨씬 많이 잡힌다.
`delete_sessions.ts` 는 나이를 조사 JSON 의 `created`(조사 시각)로 계산한다. 삭제 시점의 시각으로 다시 재면, 조사 때 기준에 안 든 폴더가 그사이 나이를 먹어 승인받은 개수보다 많이 지워진다. 지우기 직전에 경로가 기록 폴더 바로 아래인지, `cwd` 가 여전히 없는지, 가장 늦은 수정 시각이 조사 때와 같은지 다시 확인하고 하나라도 다르면 남긴다.
기본은 dry-run 이고 `--apply` 일 때만 지운다. 실패가 있으면 종료 코드가 1 이다. `cwd` 를 읽지 못한 폴더는 후보에 넣지 않는다.

```bash
node "$SKILL_DIR/scripts/survey_sessions.ts" --json-out "$ORPHANS"
node "$SKILL_DIR/scripts/delete_sessions.ts" "$ORPHANS" --older-than-days "$DAYS"           # dry-run
node "$SKILL_DIR/scripts/delete_sessions.ts" "$ORPHANS" --older-than-days "$DAYS" --apply
```

## 플러그인 캐시

| 대상 | 등급 | 정리 |
| --- | --- | --- |
| `~/.claude/plugins/cache` 의 옛 버전 폴더와 `*.tmp~*` 폴더 | 확인 필요 | 설치 기록에도 없고 실행 중 프로세스도 쓰지 않는 버전 폴더, 실패한 설치가 남긴 임시 폴더다. 지워도 플러그인 갱신이 필요한 버전을 다시 받는다. 명령은 아래 「플러그인 캐시 명령」 |
| 설치 기록이 가리키는 버전, 실행 중 프로세스가 쓰는 버전 | 유지 | 상주 루프, 훅, 오래 켜 둔 세션이 옛 버전 경로로 돌고 있다. 지우면 그 프로세스가 스크립트를 찾지 못한다 |

## 플러그인 캐시 명령

`$PLUGINS` 는 `survey_plugin_cache.ts --json-out` 이 쓴 후보 목록 파일이다.
조사는 플러그인마다 버전 폴더 수와 크기, 설치 기록이 가리키는 버전, 실행 중 프로세스가 쓰는 버전과 PID 수를 보인다. Orca 프로필의 캐시는 같은 곳을 가리키는 링크라 실제 경로 기준으로 한 번만 센다. 무엇을 「쓰는 버전」 으로 치는지는 `scripts/lib/plugin_cache.ts` 머리 주석이 소유한다.
승인 질문에는 플러그인별 후보 개수와 크기, 남기는 버전(설치 기록과 실행 중)을 근거로 적는다. 설치 기록이 없어 버전 폴더가 모두 후보인 플러그인은 조사 출력이 따로 표시하니 그 이름을 적는다.
`delete_plugin_cache.ts` 는 지우기 직전에 설치 기록과 프로세스 목록을 다시 읽는다. 조사 뒤 그 버전을 쓰는 프로세스가 생겼거나, 폴더가 다시 만들어졌거나, 경로가 캐시의 `<마켓>/<플러그인>/<버전>` 이 아니면 남긴다.
설치 기록이나 프로세스 목록을 읽지 못하면 조사와 삭제 모두 종료 코드 1 로 멈추고 아무것도 지우지 않는다. 기본은 dry-run 이고 `--apply` 일 때만 지운다.
orch 상주 루프의 플러그인 자동 갱신도 갱신에 성공한 설정 폴더에서 fos-skills 의 옛 버전 폴더를 같은 판정으로 승인 없이 바로 지운다(`delete_plugin_cache.ts` 의 `pruneOldVersions`). 승인 없이 지우므로 갱신 전에 뜬 Claude 세션이 읽고 있을 수 있는 버전도 남긴다. 세션은 명령줄에 캐시 경로가 없어 위 판정으로는 보이지 않는다. 그래서 버전마다 설치 기록에서 처음 빠진 것을 본 시각을 남기고(`retiredFile`), 그 시각이 가장 오래된 세션의 시작보다 앞선 버전만 지운다. 사용자 범위와 프로젝트 범위가 다른 버전을 가리켜도 버전마다 따로 본다. 갱신 직전 설치 기록이 가리키던 폴더(`installedBefore`)는 옛 시각을 버려, 빠졌다가 다시 설치한 버전도 이번 갱신 시각부터 센다. 임시 폴더와 다른 플러그인은 건드리지 않으므로 이 조사에는 그 나머지가 후보로 남는다.

```bash
node "$SKILL_DIR/scripts/survey_plugin_cache.ts" --json-out "$PLUGINS"
node "$SKILL_DIR/scripts/delete_plugin_cache.ts" "$PLUGINS"             # dry-run
node "$SKILL_DIR/scripts/delete_plugin_cache.ts" "$PLUGINS" --apply
```

## 반복 helper 명령

`$PATTERN` 은 `survey_sessions.ts` 가 보인 명령줄의 일부다. 종료 뒤 남은 개수가 0 인지 확인한다.

```bash
pkill -f "$PATTERN"
pgrep -f "$PATTERN" | wc -l
```
