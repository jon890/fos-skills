# 정리 후보

후보마다 등급, 명령, 이유를 적는다. 등급은 안전(승인 뒤 바로 실행), 확인 필요(내용을 열어 보거나 사용자가 정한다), 유지다.
`$VAR` 는 후보의 경로나 이름으로 채운다.

## 스왑과 재부팅

| 대상 | 등급 | 처리 | 이유 |
| --- | --- | --- | --- |
| 스왑 | 해당 없음 | 직접 지우지 않는다 | 오래 켜 둔 머신이면 재부팅을 마지막 단계로 권한다 |
| `/private/var/folders` 임시 파일 | 해당 없음 | 직접 지우지 않는다 | 재부팅 때 정리된다 |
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
| `*.ShipIt`, `*-updater` | 대기 표시가 없을 때만 안전, 있으면 유지 | 「업데이트 캐시」 절에 대기 표시(`pending`, `update.zip`, `update-info.json`)가 있으면 아직 설치하지 않은 업데이트라 지우면 그 업데이트가 사라진다. 앱이 업데이트를 설치한 뒤에 지운다 |
| `~/Library/Application Support/Claude/vm_bundles` | 확인 필요 | Claude 데스크톱 Cowork VM 이미지다. 앱 본체가 꺼져 있을 때만 지운다. `chrome-native-host` 와 `crashpad_handler` 만 떠 있으면 본체는 꺼진 것이다. 다시 쓰면 앱이 받는다 |
| `~/.codex/.tmp/marketplaces/.staging/marketplace-upgrade-*` | 하루 지난 것은 안전 | codex 플러그인 업그레이드 임시 사본이다. `~/.codex/.tmp` 전체를 임시 파일로 보지 않는다 |

## 큰 영역 후보

별도로 요청한 [Data 볼륨 확장 조사](data-survey.md)의 순위와 등급은 기본 후보에 합치지 않는다.

`survey_system.ts` 가 절로 보이는 후보다. 모두 확인 필요 등급이고, 되살릴 수 있는지와 확보량을 승인 질문에 적는다.
`$RELEASE` 는 지울 Codex 릴리스 디렉터리, `$TOOL` 과 `$VERSION` 은 사용자가 고른 mise 도구와 버전, `$DIR` 은 지울 `~/.cache` 하위 디렉터리다.

| 대상 | 등급 | 지우는 조건 | 이유 |
| --- | --- | --- | --- |
| `~/.codex/packages/standalone/releases/*` 이전 버전 | 확인 필요 | `current` 가 가리키는 버전과 명령줄에 그 경로가 든 프로세스가 있는 버전은 남긴다 | 실행 중인 codex 가 Orca 계정 디렉터리 같은 다른 경로를 쓸 수 있다. 「Codex 이전 버전」 절의 `current`, `실행중` 표시를 따른다 |
| `~/Library/Application Support/Cursor/snapshots` | 확인 필요 | 절이 「Cursor 실행 중: 아니오」 라고 할 때만 | Cursor 가 켜져 있으면 쓰는 중일 수 있다 |
| mise 가 지울 수 있다고 본 버전 | 확인 필요 | 사용자가 고른 도구만. 절에서 `실행중` 표시가 붙은 버전은 남긴다 | `mise prune` 은 사용자가 고르지 않은 도구까지 지우므로 돌리지 않는다. 실행 중인 프로세스가 쓰는 버전을 지우면 그 프로세스가 깨진다 |
| 오래된 `~/.cache` 하위 디렉터리 | 확인 필요 | 절의 「프로세스 없음」 이고 마지막 수정이 사용자가 정한 기준보다 오래됐을 때만 | 프로세스 확인은 명령줄에 그 경로가 있는지만 보므로 열린 파일은 못 잡는다 |

`rm -rf` 의 변수는 `${VAR:?}` 형식으로 쓴다. 변수가 비면 셸이 오류로 멈춘다.

```bash
rm -rf "${RELEASE:?}"
mise uninstall "$TOOL@$VERSION"
rm -rf "${HOME:?}/Library/Application Support/Cursor/snapshots"
rm -rf "${DIR:?}"
```

## 휴지통

휴지통만 다시 조사할 때는 아래 명령만 쓴다. `$TRASH` 는 휴지통 밖의 새 경로다. 열거하거나 저장하지 못하면 이전 목록으로 진행하지 않는다.

```bash
node "$SKILL_DIR/scripts/survey_system.ts" --trash-only --trash-json-out "$TRASH"
```

확인한 합계와 미확인 개수를 따로 보인다. 측정 중 바뀌거나 식별하지 못한 항목은 목록에서 빠진다. 미리보기와 실행에 승인한 같은 파일을 쓰고 재조사하면 새로 승인받는다. 맨 위 항목의 식별 정보로는 하위 내용만 바뀌거나 마지막 확인 직후 교체된 경우까지 잡지 못한다.

| 경로 | 등급 | 정리 |
| --- | --- | --- |
| `~/.Trash` | 확인 필요 | 승인 질문에 「로컬 스냅샷과 휴지통」 절의 크기와 맨 위 항목 수를 적고, 승인 뒤 조사 때 남긴 목록의 항목만 `delete_trash.ts` 로 지운다(아래 명령). 되돌릴 수 없고 사용자가 안의 내용을 모를 수 있다. 절이 orch 사본 폴더(`orch-cleanup-*`, `orch-feedback`, `orch-study-*`)를 보이면 폴더마다 크기와 마지막 수정 시각을 함께 적고, 지우면 정리한 지시서와 개선 후보 원본을 되살릴 수 없다고 알린다 |

`$TRASH` 는 `survey_system.ts --trash-json-out "$TRASH"` 가 쓴 목록 파일이다. `find ~/.Trash ... -exec rm` 으로 통째로 비우지 않는다. 승인 뒤에 들어온, 사용자가 본 적 없는 항목까지 지운다.

```bash
node "$SKILL_DIR/scripts/delete_trash.ts" "$TRASH"             # dry-run
node "$SKILL_DIR/scripts/delete_trash.ts" "$TRASH" --apply
```

## 도구 캐시 명령

승인 질문에 도구마다 이름과 `survey_system.ts` 가 보인 크기를 적고, 승인한 도구의 명령만 돌린다.

| 대상 | 등급 | 명령 |
| --- | --- | --- |
| npm | 안전 | `npm cache clean --force` |
| Homebrew | 안전 | 아래 `brew cleanup`. `-n` 출력의 목록을 승인받은 뒤 `-n` 없이 돌린다 |
| uv | 안전 | 아래 `uv cache clean`. 실행 중인 `uv`, `uvx` 가 있으면 건너뛴다 |
| pip | 안전 | `pip3 cache purge` |
| pnpm | 안전 | `pnpm store prune` |
| Docker 빌드 캐시 | 안전 | `docker_cleanup.ts builder-prune` (승인한 런타임마다. 아래 「Docker」 참고) |
| bun | 안전 | `pgrep -fl 'bun install'` 로 설치 중인 bun 이 없는지 본 뒤 `rm -rf "${HOME:?}/.bun/install/cache"` |

```bash
HOMEBREW_NO_AUTOREMOVE=1 brew cleanup -n --prune=all
HOMEBREW_NO_AUTOREMOVE=1 brew cleanup --prune=all
```

`HOMEBREW_NO_AUTOREMOVE=1` 을 빼면 `brew cleanup` 이 쓰지 않는다고 본 formula 까지 제거한다.

```bash
pgrep -fl '(^|/)uvx? |/uv/archive-v0/'
```

위 명령이 한 줄이라도 내면 여기서 멈추고 보고에 적는다. 아무것도 내지 않았을 때만 아래를 돌린다.

```bash
UV_LOCK_TIMEOUT=10 uv cache clean
```

`uvx` 프로그램은 캐시 안의 환경에서 돈다. uv 는 0.8.20 부터 `uvx` 가 도는 내내 캐시를 잠가 `uv cache clean` 이 기다리지만 옛 버전과 `--force` 는 쓰는 중인 환경을 지운다. `--force` 는 쓰지 않는다.

**`npm cache clean --force` 는 `~/.npm/_cacache` 만 비운다.** `~/.npm/_npx` 는 그대로라 종료 코드 0 이어도 확보량이 0 일 수 있다. 확보량은 `~/.npm` 합계가 아니라 `_cacache` 크기로 약속한다.

**`bun pm cache rm` 은 프로젝트 밖에서 아무것도 지우지 않는다.** 「Run "bun init"」 만 내고 종료 코드 0 으로 끝난다. 폴더를 지워서 비운다.

**`pnpm store prune` 은 참조되지 않는 패키지만 지운다.** store 대부분이 프로젝트에서 쓰이면 거의 줄지 않는다. 큰 확보량을 약속하지 않는다.

## Node 컴파일 캐시

fos-skills 의 테스트 실행기(`scripts/run-tests.ts`)가 켜는 Node 컴파일 캐시다. 지금 실행기는 checkout 마다 따로 두고, `survey_system.ts` 의 도구 캐시 절은 더는 쓰지 않는 옛 자리의 크기를 보인다.

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| 옛 자리 `~/.cache/fos-skills/node-compile-cache` 전체 | 안전 | 지금 실행기는 이 자리에 쓰지 않는다. 옛 main 위의 워크트리가 테스트를 돌리는 중이어도 지우면 그 실행이 캐시 없이 컴파일할 뿐이다 |
| 워크트리의 `node_modules/.cache/node-compile-cache` | 정리하지 않음 | 워크트리를 지울 때 함께 지워진다 |
| 주 checkout 의 `node_modules/.cache/node-compile-cache` | 정리하지 않음 | 실행기가 상한(`COMPILE_CACHE_MAX_ENTRIES`)을 넘으면 비운다 |

옛 자리를 지우는 명령이다. 첫 명령으로 크기를 보이고, 승인 뒤에 둘째 명령을 돌린다.

```bash
du -sh "${HOME:?}/.cache/fos-skills/node-compile-cache"
```

```bash
rm -rf "${HOME:?}/.cache/fos-skills/node-compile-cache"
```

## npx 캐시

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| `~/.npm/_npx` | 확인 필요 | npx 로 띄운 MCP 서버 같은 실행 중 프로세스가 그 디렉터리를 쓴다 |

기준 일수보다 오래된 하위 디렉터리만, 그 경로를 쓰는 프로세스가 없는지 확인한 뒤 지운다.
`$DAYS` 는 기준 일수로 기본 30 이고, 사용자가 다른 값을 정하면 그 값을 쓴다(사용자 결정 2026-12-23). `$DIR` 는 위 `find` 가 보인 하위 디렉터리다.

```bash
find ~/.npm/_npx -mindepth 1 -maxdepth 1 -type d -mtime +"$DAYS"
pgrep -fl _npx
rm -rf "${DIR:?}"
```

`pgrep` 이 그 디렉터리를 쓰는 프로세스를 보이면 그 디렉터리는 남긴다.

## Docker

런타임마다 다른 값과 디스크 회수 방법은 `references/runtimes.md` 가 정한다. `$RUNTIME` 은 승인한 런타임의 id 이고 `survey_docker.ts` 출력의 `## 런타임 ...` 에 보인다.
이 맥 밖의 엔진(ssh, tcp)은 정리하지 않는다. `delete_volumes.ts` 와 `docker_cleanup.ts` 도 종료 코드 5 로 거부한다.
둘 다 dry-run 으로 먼저 보인 뒤 승인한 것만 `--apply` 로 지운다. 지운 뒤에는 SKILL.md 5단계대로 VM 디스크를 회수해야 호스트 디스크가 늘어난다.

### 익명 volume

이름이 64자리 hex 인 익명 volume 은 대개 컨테이너를 지울 때 남은 테스트 DB 데이터다. 기본 등급은 확인 필요다.

- **`docker volume prune` 을 쓰지 않는다.** 정리 도중 다른 세션이 시작한 테스트의 volume 까지 지울 수 있다.
- `postgres`, `mysql` 로 분류된 테스트 DB 데이터는 안전에 가깝다. `other` 는 에이전트 홈(`SOUL.md`, `auth.json`)이나 SQLite 파일일 수 있어 테스트 DB 와 따로 묻고, 승인 뒤 `--kind other` 로만 지운다.
- 조사 때 열어 본 volume 만 지운다. 열지 않은 volume 과 최근 24시간 안에 생긴 volume 은 스크립트가 남긴다.
- ryuk 경고가 나면 다른 세션이 테스트 중이다. 사용자에게 알리고, 테스트가 끝난 뒤 다시 조사한다. 그동안 `--apply` 는 종료 코드 3 으로 거부된다.

`$VOLUMES` 는 `survey_docker.ts` 가 그 런타임에 낸 `volume 조사 파일:` 경로다.

```bash
node "$SKILL_DIR/scripts/delete_volumes.ts" "$VOLUMES"                    # dry-run
node "$SKILL_DIR/scripts/delete_volumes.ts" "$VOLUMES" --apply            # 테스트 DB
node "$SKILL_DIR/scripts/delete_volumes.ts" "$VOLUMES" --apply --kind other   # 따로 승인받은 other
```

### 이미지와 빌드 캐시

- 오래됐거나 같은 이미지의 이전 버전, `<none>` 태그는 안전에 가깝다. 최근 하루 안에 만든 로컬 테스트 이미지는 확인 필요다.
- 승인 질문에 이미지 확보량을 적을 때는 "최대" 로 적고 약속하지 않는다. 남는 이미지와 레이어를 공유하면 실제 확보량이 훨씬 작다.
- 분류(대개 `미사용`)를 통째로 승인받았으면 `--class` 로 넘긴다. 일부만 승인받았을 때만 조사 출력의 `rmi=` 값을 `$REF` 로 넘긴다.
- 조사 뒤 태그가 다른 이미지로 옮겨 갔거나 이름이 없던 이미지에 태그가 붙어 `[건너뜀]` 이 나오면 보고에 적는다. 지우려면 다시 조사해 승인받는다.
- 확인용으로 받은 이미지(`alpine` 등)는 끝나고 지운다.

`$IMAGES` 는 `survey_docker.ts` 가 그 런타임에 낸 `이미지 조사 파일:` 경로다. 옵션은 위치 인자 앞에 둔다.

```bash
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --images-json "$IMAGES" --class 미사용 "$RUNTIMES" rmi            # dry-run
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply --images-json "$IMAGES" --class 미사용 "$RUNTIMES" rmi
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply --images-json "$IMAGES" --class 미사용 --class '확인 필요(최근 생성)' "$RUNTIMES" rmi   # 두 분류를 한 번에
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply --images-json "$IMAGES" "$RUNTIMES" rmi "$REF"           # 일부만 승인받았을 때
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" "$RUNTIMES" builder-prune           # dry-run
node "$SKILL_DIR/scripts/docker_cleanup.ts" --runtime "$RUNTIME" --apply "$RUNTIMES" builder-prune
```

`builder-prune` 은 빌드 캐시가 크면 5분을 넘기므로 백그라운드로 돌린다.

#### 빌드 캐시 상한 설정

Docker 의 기본 빌더(`docker` 드라이버)는 주기적으로 빌드 캐시를 정리한다. 상한은 이 정리 작업의 기준이며 빌드 중에는 넘을 수 있다. 이미지, 볼륨, 컨테이너는 그대로 남긴다. 별도 빌더를 쓰면 해당 빌더의 `buildkitd.toml` 에서 설정한다. [Docker 빌드 캐시 정리 문서](https://docs.docker.com/build/cache/garbage-collection/)

1. [런타임 표](runtimes.md#직접-지원하는-런타임)에서 이 맥의 대상 context 를 찾아 `$DOCKER_CONTEXT_NAME` 에 넣는다. `docker --context "$DOCKER_CONTEXT_NAME" ps` 로 실행 중인 컨테이너를 확인한다. 각 컨테이너의 ID 를 `$CONTAINER_ID` 에 넣고 아래 명령으로 재시작 정책을 본다. 자동으로 돌아오지 않는 컨테이너의 시작 방법을 확인하고, 이 런타임을 쓰는 테스트와 빌드가 끝날 때까지 기다린다. [Docker 재시작 정책](https://docs.docker.com/engine/containers/start-containers-automatically/)

   ```bash
   docker --context "$DOCKER_CONTEXT_NAME" inspect --type container --format '{{.Name}} {{.HostConfig.RestartPolicy.Name}}' "$CONTAINER_ID"
   ```

2. 설정 변경과 재시작은 사용자 승인 뒤에만 한다. `20GB` 는 예시다. 이미지와 볼륨에 필요한 디스크 여유를 먼저 남기고, 자주 돌리는 빌드의 캐시를 얼마나 유지할지 보고 상한을 고른다. [런타임별 설정](runtimes.md#빌드-캐시-상한-설정) 예시를 기존 설정에 합친다.
3. [런타임별 재시작 방법](runtimes.md#빌드-캐시-상한-설정)을 따른다. 재시작 동안 실행 중인 컨테이너가 중단된다. 엔진이 돌아오면 `docker --context "$DOCKER_CONTEXT_NAME" ps` 로 필요한 컨테이너가 돌아왔는지 확인한다.
4. `docker --context "$DOCKER_CONTEXT_NAME" buildx inspect "$DOCKER_CONTEXT_NAME"` 로 context 에 연결된 기본 빌더를 확인한다. `Driver: docker` 와 마지막 전체 캐시 규칙(`All: true`, 필터 없음)의 `Max Used Space` 를 본다. [기본 빌더와 context](https://docs.docker.com/build/builders/#default-builder), [Buildx 출력 형식](https://github.com/docker/buildx/blob/master/commands/inspect.go)

   Docker 는 이 설정의 `GB` 를 `GiB` 로 읽으므로 숫자를 그대로 비교한다. 예를 들어 `20GB` 를 설정하면 `20GiB` 로 표시된다. [Docker Engine 단위 처리](https://github.com/moby/moby/blob/master/daemon/internal/builder-next/controller.go)

캐시가 줄면 먼저 VM 안에 여유 공간이 생긴다. 맥에서 공간을 돌려받고 확보량을 확인하려면 [5단계](../SKILL.md#5-재측정과-보고)의 `runtime_reclaim.ts` 를 쓴다. 런타임에 따라 스크립트가 VM 디스크를 회수하거나 런타임이 돌려준 공간을 잰다.

## Gradle

`survey_gradle.ts` 가 "삭제 후보" 로 낸 버전만 `~/.gradle/wrapper/dists`, `~/.gradle/caches`, `~/.gradle/daemon` 에서 지운다. 안전 등급이다.
사용자가 승인한 뒤 출력 끝의 「승인 뒤 돌릴 명령」 줄을 그대로 돌린다. glob 반복문으로 바꿔 쓰지 않는다. 사용자가 승인한 목록과 실행 명령이 같아야 한다.
종료 코드 1 이면 실행 중 데몬을 확인하지 못한 것이다. Gradle 은 정리하지 않고 보고에 적는다.

### 빌드 캐시

`survey_gradle.ts` 의 「빌드 캐시」 절이 `~/.gradle/caches/build-cache-1` 의 크기와 7일 넘게 쓰지 않은 몫을 보인다. 버전 정리와 다른 묶음으로 묻는다.

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| `~/.gradle/caches/build-cache-1` | 확인 필요 | 도는 Gradle 빌드가 없을 때만 지운다. 지우면 다음 빌드가 느려질 뿐이고 Gradle 이 다시 채운다 |

- 승인 질문에 전체 크기와 7일 넘게 쓰지 않은 몫을 함께 적는다. 뒤의 값은 파일 시각으로 어림한 것이라 약속하지 않는다.
- Gradle 은 쓰지 않은 항목을 기본 7일 뒤 스스로 지운다. 7일 넘은 몫이 작으면 지워도 곧 다시 차므로, 아래 「보관 일수 줄이기」 를 먼저 권한다.

승인 뒤 도는 빌드가 있는지 본다.

```bash
pgrep -fl 'Gradle(Daemon|Main|WorkerMain)|gradle-wrapper[.]jar'
```

위 명령이 한 줄이라도 내면 지우지 않고 보고에 적는다. 쉬고 있는 데몬도 보이지만 빌드 중인 것과 구분할 수 없다. 아무것도 내지 않고 종료 코드 1 일 때만 아래를 돌린다.

```bash
rm -rf "${HOME:?}/.gradle/caches/build-cache-1"
```

**보관 일수 줄이기.** Gradle 8.8 이상에서 `~/.gradle/init.d/cache-settings.gradle.kts` 에 아래처럼 적으면 5일로 준다. 프로젝트의 설정 파일에서는 바꿀 수 없다. 사용자의 설정이라 스킬이 쓰지 않고 안내만 한다. [Gradle 공식 문서](https://docs.gradle.org/current/userguide/directory_layout.html#dir:gradle_user_home:configure_cache_cleanup)

```kotlin
beforeSettings {
    caches {
        buildCache.setRemoveUnusedEntriesAfterDays(5)
    }
}
```

## 프로젝트 산출물

더 이상 쓰지 않는 프로젝트(`(deprecated)` 같은 표시)의 `node_modules`, `build`, `.gradle`, `.next` 는 소스를 남기고 지운다. 확인 필요 등급이고, 프로젝트 단위로 사용자에게 묻는다.
`$PROJECT` 는 사용자가 고른 프로젝트 경로, `$ARTIFACTS` 는 조사 파일이다. 조사가 `[후보]` 로 낸 목록을 승인받는다. `[살펴볼 것: ...]` 이 붙은 줄은 승인 질문에 그 이유를 적는다. 일부만 승인받았으면 `--path` 로 그 경로만 넘긴다.

```bash
node "$SKILL_DIR/scripts/survey_artifacts.ts" --json-out "$ARTIFACTS" "$PROJECT"
node "$SKILL_DIR/scripts/delete_artifacts.ts" "$ARTIFACTS"             # dry-run
node "$SKILL_DIR/scripts/delete_artifacts.ts" "$ARTIFACTS" --apply
```

## 끝난 세션의 임시 폴더

Claude Code 는 세션마다 `/private/tmp/claude-<uid>` 아래에 임시 폴더를 만들고 세션이 끝나도 지우지 않는다. 에이전트가 만든 저장소 사본과 빌드 결과가 남아 커진다.

| 대상 | 등급 | 정리 |
| --- | --- | --- |
| `survey_agent_tmp.ts` 가 `[후보]` 로 낸 폴더 | 확인 필요 | 아래 명령으로 지운다. 그 세션을 이어서 열어도 임시 파일은 되살아나지 않는다 |
| `[유지]` 로 낸 폴더 | 유지 | 지금 세션이거나 살아 있는 세션이거나, 그 세션의 폴더를 쓰는 프로세스가 있거나, 하루 안에 바뀌었거나, 확인하지 못했다. 이유가 줄 끝에 있다 |
| 「모르는 모양」 절의 항목 | 유지 | 무엇인지 확인되지 않은 배치다. 크기만 보고하고 지우지 않는다 |

- 승인 질문에 폴더마다 경로, 크기, 마지막으로 바뀐 시각을 적는다. 폴더가 많으면 큰 것부터 적고 나머지는 개수와 합계로 적는다. 안의 저장소 사본에 커밋하거나 push 하지 않은 변경이 있으면 함께 사라진다는 점도 적는다. 일부만 승인받았으면 `--path` 로 그 경로만 넘긴다.
- 조사와 삭제 모두 쓰는 프로세스를 `ps` 와 `lsof` 로 확인하지 못하면 종료 코드 1 로 끝나고 후보를 만들거나 지우지 않는다.
- 한 세션의 임시 폴더는 번호 폴더(`s/<번호>`)와 세션 id 폴더(`<작업 폴더 이름>/<세션 id>`) 둘이다. 한쪽을 쓰는 프로세스가 있으면 다른 쪽도 남긴다. 번호 계산이 맞는지 확인하지 못했는데 어느 세션의 것인지 모르는 번호 폴더를 쓰는 프로세스가 있으면 모두 남긴다.
- 세션 번호로 살아 있는 세션을 찾는 공식 명령은 없다. 스크립트는 Claude Code 가 `~/.claude/sessions` 에 남기는 실행 중 세션 기록과, 세션 id 로 계산한 번호를 쓴다. 둘 다 공식 문서에 없는 내부 형식이다. 살아 있는 세션의 번호 폴더가 모두 계산한 자리에 있으면 번호 계산이 맞는 것으로 본다.
- 살아 있는 세션에 번호 폴더가 없는 컴퓨터도 있다. 그때는 남아 있는 세션 id 폴더와 대화 기록(`~/.claude/projects`)의 파일 이름으로 번호 폴더의 주인을 찾는다. 모두 찾으면 세션마다 판정하고, 하나라도 찾지 못하면 번호 폴더를 모두 남긴다. 대화 기록과 임시 폴더를 함께 정리하면 임시 폴더를 먼저 지운다.
- 「세션을 알 수 없는 claude 프로세스가 있다」 로 모두 남았으면 그 PID 와 `ps -o command= -p "$PID"` 로 본 명령을 보고에 적는다. 다른 설정 폴더로 띄웠거나, 기록을 남기지 않는 버전이거나, `claude mcp serve` 처럼 대화 세션이 아닌 실행이라 어느 폴더를 쓰는지 알 수 없다. 스킬이 그 프로세스를 끝내지 않고, 사용자가 닫은 뒤 다시 조사한다.
- 폴더의 크기를 정한 시간 안에 다 재지 못하면 확인하지 못한 것으로 남긴다.

`$AGENT_TMP` 는 `survey_agent_tmp.ts --json-out "$AGENT_TMP"` 가 쓴 후보 파일이다.

```bash
node "$SKILL_DIR/scripts/delete_agent_tmp.ts" "$AGENT_TMP"             # dry-run
node "$SKILL_DIR/scripts/delete_agent_tmp.ts" "$AGENT_TMP" --apply
node "$SKILL_DIR/scripts/delete_agent_tmp.ts" "$AGENT_TMP" --apply --path "$DIR"   # 일부만 승인받았을 때
```

- 지우기 직전에 폴더마다 조건을 다시 확인한다. 그 확인 전에 다시 쓰기 시작한 폴더는 `[유지]` 로 남는다. 이유를 보고에 적는다.
- 확인한 뒤부터 다 지울 때까지(1초 안팎과 지우는 시간) 쓴 것은 막지 못하고 함께 지워진다. `--apply` 가 도는 동안 옛 세션을 다시 열지 않도록 사용자에게 알린다.
- `--apply` 는 폴더마다 프로세스를 다시 읽어 오래 걸린다(폴더 22개에 10.5초). 폴더가 많으면 백그라운드로 돌린다.

## 대화 기록과 계정

| 대상 | 등급 | 이유 |
| --- | --- | --- |
| `~/.claude/projects`, `~/.codex/sessions`, `orca/codex-accounts/*/home/sessions` | 확인 필요 | 지우면 resume 할 수 없다. 기본 기준은 30일이다. 명령은 아래 「대화 기록 명령」 |
| 워크트리가 사라진 Claude 기록 폴더(`~/.claude/projects` 하위) | 확인 필요 | 안의 `cwd` 경로가 이미 없는 폴더다. 명령은 아래 「워크트리가 사라진 대화 기록 명령」. `harness-cleanup` 의 사용 기록 감사(`session_log.ts`)가 이 기록을 입력으로 읽으므로 지우면 감사 자료가 준다 |
| `orca/codex-accounts/*` 디렉터리 자체 | 유지 | 로그인 정보가 들어 있어 지우지 않는다. 그 안의 `home/sessions` 만 정리 대상이다 |
| `.orca-worktree-trash` | 유지 | Orca 가 관리한다 |
| 반복 helper 프로세스 | 확인 필요 | 절차와 명령은 `git-and-sessions.md` 의 "프로세스 종료" |

## 대화 기록 명령

`$LOG_DIR` 은 `survey_sessions.ts` 가 보인 디렉터리, `$DAYS` 는 사용자가 정한 기준 일수, `$LOGS` 는 지울 목록을 둘 파일이다.
첫 두 명령으로 목록을 만들어 개수를 보이고, 승인 뒤 셋째 명령으로 그 목록만 지운다. 목록을 만든 뒤 이어 쓴 기록은 남는다.

```bash
find "$LOG_DIR" -type f -mtime +"$DAYS" -print0 > "$LOGS"
tr -cd '\0' < "$LOGS" | wc -c
xargs -0 sh -c 'for f; do find "$f" -type f -mtime +"$0" -delete; done' "$DAYS" < "$LOGS"
```

## 워크트리가 사라진 대화 기록 명령

`survey_sessions.ts` 의 「워크트리가 사라진 대화 기록」 절이 3일, 7일, 14일, 30일 넘은 묶음마다 개수와 크기를 보인다. 기준 일수는 사용자가 정한다.
승인 질문에 묶음별 개수와 크기를 그대로 보이고, `harness-cleanup` 감사 자료가 준다는 점을 적는다.

```bash
node "$SKILL_DIR/scripts/delete_sessions.ts" "$ORPHANS" --older-than-days "$DAYS"           # dry-run
node "$SKILL_DIR/scripts/delete_sessions.ts" "$ORPHANS" --older-than-days "$DAYS" --apply
```

보관 기간이 지난 orch 워크트리 기록은 orch 상주 루프가 지운다. 워크트리 루트가 남은 기록, orch 를 쓰지 않는 저장소의 기록, 주 checkout 이나 워크트리 루트를 확인하지 못한 기록은 이 승인 경로에 남긴다.

## 플러그인 캐시

| 대상 | 등급 | 정리 |
| --- | --- | --- |
| `~/.claude/plugins/cache` 의 옛 버전 폴더와 `*.tmp~*` 폴더 | 확인 필요 | 설치 기록에도 없고 실행 중 프로세스도 쓰지 않는 버전 폴더, 실패한 설치가 남긴 임시 폴더다. 지워도 플러그인 갱신이 필요한 버전을 다시 받는다. 명령은 아래 「플러그인 캐시 명령」 |
| 설치 기록이 가리키는 버전, 실행 중 프로세스가 쓰는 버전 | 유지 | 상주 루프, 훅, 오래 켜 둔 세션이 옛 버전 경로로 돌고 있다. 지우면 그 프로세스가 스크립트를 찾지 못한다 |

## 플러그인 캐시 명령

승인 질문에는 플러그인별 후보 개수와 크기, 남기는 버전(설치 기록과 실행 중)을 근거로 적는다. 설치 기록이 없어 버전 폴더가 모두 후보인 플러그인은 조사 출력이 따로 표시하니 그 이름을 적는다.
설치 기록이나 프로세스 목록을 읽지 못하면 조사와 삭제 모두 종료 코드 1 로 멈추고 아무것도 지우지 않는다.
fos-skills 의 옛 버전 폴더는 orch 상주 루프의 자동 갱신이 따로 지우므로, 이 조사에는 그 나머지가 후보로 남는다.

```bash
node "$SKILL_DIR/scripts/delete_plugin_cache.ts" "$PLUGINS"             # dry-run
node "$SKILL_DIR/scripts/delete_plugin_cache.ts" "$PLUGINS" --apply
```
