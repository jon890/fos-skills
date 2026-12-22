# orch: 끝난 작업의 Docker 자원과 대화 기록을 회수하는 기술 설계

스펙: [spec.md](spec.md)

확인한 스펙(2026-12-18)의 구현 경계다.
사용자 동작과 보존 정책은 스펙 결정 표가 기준이고, 이 문서는 그 정책을 어느 모듈이 어떻게 지키는지 정한다.
제품 결정을 바꾸지 않는다.
ADR 은 만들지 않는다.
이유는 아래 결정 표에 있다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | PATH 맨 앞의 `docker` 래퍼가 작업 폴더 안 `run`, `create`, `build`, `buildx build`, `volume create` 에만 라벨을 붙인다. 작업 폴더 밖이면 인자와 환경 변수를 그대로 두고 진짜 `docker` 를 실행한다 |
| REQ2 | 래퍼가 작업 폴더 안에서 `docker compose` 를 실행할 때 `ORCH_DISPATCH_ID` 만 넣는다. 공통 지시서가 compose 파일에 그 값을 쓰는 라벨 줄을 넣으라고 안내한다. 값이 비어 있으면 어느 정리도 지우지 않는다 |
| REQ3 | 워크트리를 지울 때와, 그 뒤의 정리마다 그 dispatch 의 라벨이 확인된 컨테이너, 이미지, 볼륨만 지운다. 다른 dispatch 의 라벨은 조건이 맞지 않아 남는다 |
| REQ4 | 이미지 라벨은 자식 컨테이너와 그 위에 빌드한 이미지에 복사된다. 삭제는 생성 인덱스에 있는 ID 만 대상으로 하고, 컨테이너는 래퍼가 붙인 `orch.created` 또는 compose 작업 폴더가 워크트리일 때만 지운다 |
| REQ5 | 남은 컨테이너가 하나라도 쓰는 이미지와 볼륨은 라벨과 실행 여부와 관계없이 남긴다. 정리 출력에 남긴 이유 줄을 낸다 |
| REQ6 | 라벨이 없는 자원은 지우지 않는다. 지운 워크트리의 컨테이너가 쓰던 이미지 가운데 이 머신에서 빌드한 것만 `라벨 없어 남김` 으로 이름과 크기를 낸다. 빌드 여부는 inspect 의 `Identity` 로 본다 |
| REQ7 | 종류별 개수와 크기, VM 디스크 파일은 줄지 않는다는 안내를 한 줄로 낸다. dry-run 은 지금처럼 `지울 것` 이고 자원은 그대로 둔다 |
| REQ8 | 생성 인덱스는 저장소 상태 보존 기한 밖에 둔다. 정리가 돌 때마다 끝난 dispatch 의 인덱스를 다시 보고, 아직 일하는 dispatch 와 워크트리가 남은 dispatch 는 건너뛴다 |
| REQ9 | Docker 를 실행하지 못하거나 데몬이 응답하지 않으면 지금처럼 `Docker 정리 건너뜀` 한 줄만 내고 예외 없이 돌아온다. 워크트리와 브랜치 정리는 계속한다 |
| REQ10 | 느린 틱이 `findOrphanSessions` 결과에서 orch 워크트리 경로만 고르고, `delete_sessions.ts` 의 `processItem` 으로 보관 기간이 지난 기록을 지운다. 나이는 `newest_mtime` 이고 지우기 직전에 `recheck` 를 탄다 |
| REQ11 | 보관 기간은 머신 설정 `machine.session_keep_days` 다. 없으면 14일, `false` 면 지우지 않는다. 저장소 설정은 읽지 않는다 |
| REQ12 | 지운 개수와 바이트 합을 그 틱의 `state/loop.log` 한 줄로 남긴다 |
| REQ13 | 빠른 틱이 홈 폴더의 `statfs` `bavail` 을 재고, 기준 아래이고 마지막 알림 후 24시간이 지났으면 주 Run 에 바로 알린다. 기준은 `machine.disk_free_gb`, 기본 50 이다 |
| REQ14 | 빌드 캐시, 도구 캐시, 휴지통, 워크트리가 남아 있는 대화 기록, 꺼진 컨테이너 런타임은 삭제 함수가 호출하지 않는다. 두 PR 이 각자 자기 범위에서 이 경계를 지킨다 |

## 책임과 경계

Docker 회수는 `skills/orch/scripts/lib/cleanup/docker.ts` 가 맡는다.
지금 이 파일이 compose `working_dir` 컨테이너와 저장소 `docker` 규칙의 삭제와 남김을 정한다.
라벨 회수는 그 함수에 더하고, 새 스킬이나 새 서비스는 만들지 않는다.
호출 자리는 둘이다.
`skills/orch/scripts/cleanup/remove-worktree.ts` 는 워크트리를 지운 직후 그 워크트리의 dispatch 를 회수한다.
`skills/orch/scripts/cleanup/steps/docker.ts` 의 저장소 정리는 매번 끝난 dispatch 의 인덱스를 다시 본다.
`dockerCleanup` 은 워크트리 인자와 저장소 `docker` 규칙이 둘 다 비어 있으면 바로 돌아온다.
라벨 회수는 그 반환에 걸리지 않는다.
`docker` 절이 없는 저장소도 자기 `repo` 의 인덱스를 본다.
`docker` 절이 깨져 `ConfigError` 이면 지금처럼 그 단계가 종료 코드 2 로 끝나고, 라벨 회수도 하지 않는다.
`finish-pr.ts` 는 정리를 부르기만 하고 Docker 라벨을 정하지 않는다.
저장소 설정의 `docker.containers` 와 `docker.images` 규칙은 그대로 둔다.

라벨을 붙이는 래퍼는 `~/.local/bin/docker` 다.
원본은 `skills/orch/bin/docker-label` 이고, `bin/orch` 와 같이 타입 문법이 없는 실행기다.
플러그인 루트 `bin/` 에 두지 않는다. [ADR-004](../../adr/004-no-plugin-bin.md) 가 그 폴더에 `orch` 하나만 두고, 그 폴더는 이 플러그인을 켠 모든 Claude 세션의 PATH 에 들어가기 때문이다(코디네이터 결정 2026-12-18).
설치 기록의 번들 진입점으로 인자를 넘긴다. 사본은 옆의 `~/.local/bin/orch` 사본이 고른 번들의 `skills/orch/bin/docker.ts` 를 부른다.
`orch doctor install-cli` 가 이 파일을 `~/.local/bin/docker` 로 복사한다.
둘째 줄에 `fos-skills docker wrapper` 를 적는다.
그 줄이 없는 파일이 이미 있으면 덮지 않고 이유 줄을 낸다.
PATH 에 이 폴더가 없으면 그 명령이 이미 안내하는 대로, 비대화형 셸도 읽는 `~/.zshenv` 에 이 폴더를 PATH 앞에 둔다.
worker 를 띄울 때 환경 변수를 넘기지 못하므로(`skills/orch/scripts/lib/launch/worker-path.ts`) 래퍼가 작업 폴더로 dispatch 를 찾는다.
SessionStart 훅만으로는 Codex 와 Orca 터미널의 `docker` 를 감싸지 못한다.

대화 기록 회수와 디스크 알림은 상주 루프의 새 단계다.
기록 삭제 판단은 `skills/machine-cleanup/scripts/delete_sessions.ts` 의 `recheck` 와 `processItem` 을 그대로 import 한다.
사라진 작업 폴더를 찾는 함수는 `skills/machine-cleanup/scripts/lib/session_survey.ts` 의 `findOrphanSessions` 다.
orch 가 machine-cleanup 을 import 하는 방향은 `skills/orch/scripts/loop/plugin-auto-update.ts` 가 `pruneOldVersions` 를 가져오는 것과 같다.
machine-cleanup 은 orch 를 import 하지 않는다.
프로세스를 띄워 CLI 를 부르지 않는다.

분리 신호는 이렇게 본다.
쓰는 사람은 지금 orch 정리와 같은 사용자다.
배포 환경도 같은 머신의 orch 프로세스다.
기존 운영 코드가 생성 인덱스를 거꾸로 읽어 동작하지는 않는다.
데이터 수명만 저장소 `.orch/state` 와 다르다.
`cleanup.state_days`(기본 3일)가 `launched-workers` 를 지우면, Docker 가 그보다 오래 꺼져 있을 때 이미지 회수 근거가 사라진다.
그래서 인덱스 파일만 머신 설정 디렉터리에 두고, 코드는 기존 정리 모듈에 둔다.
새 모듈로 나누지 않는다.

## 다른 기능의 규칙 변경

도메인 문서는 없다.
스펙이 넘긴 기존 규칙 두 개는 구현 PR 에서 코드와 함께 고친다.
설계 PR 에서는 문서를 동작보다 먼저 바꾸지 않는다.

| 지금 규칙 | 기준 문서 | 고치는 PR | 바뀌는 내용 |
| --- | --- | --- | --- |
| 이름 있는 볼륨은 남긴다 | `skills/orch/references/cleanup.md` 의 Docker 자원 반납 | Docker 회수 PR | 라벨 `orch.dispatch` 가 비어 있지 않은 볼륨은 아래 삭제 규칙으로 지운다. 라벨이 없거나 빈 볼륨은 지금처럼 남긴다 |
| 워크트리가 사라진 대화 기록은 사람 승인으로 지운다 | `skills/machine-cleanup/references/targets.md` 의 워크트리가 사라진 대화 기록 명령. `git-and-sessions.md` 는 그 절차를 가리킨다 | 루프 PR | 보관 기간이 지난 orch 워크트리 기록은 루프가 지운다. 워크트리가 남아 있는 기록과 orch 워크트리가 아닌 기록은 승인 경로에 남긴다 |
| 실행 중인 컨테이너가 경로를 쓰면 워크트리를 남긴다 | `skills/orch/references/cleanup.md` 의 정리, `dockerWorktreeBlocker` | Docker 회수 PR | 이번 회수가 지울 컨테이너는 워크트리를 남기는 이유에서 뺀다. 그 밖 컨테이너는 지금처럼 워크트리를 남긴다 |
| 머신 설정 키 | `docs/data-schema.md` 의 머신 설정, `skills/orch/scripts/core/machine-config.ts` | 루프 PR | `machine.session_keep_days`, `machine.disk_free_gb` 를 더한다 |
| 생성 인덱스 형식 | `docs/data-schema.md` | Docker 회수 PR | 아래 인덱스 필드를 스키마 절로 추가한다 |
| compose 라벨 안내 | `skills/orch/templates/spec-common.md` | Docker 회수 PR | 라벨 키와 환경 변수 이름을 안내 줄로 넣는다. 띄우기 때 복사되는 공통 지시서의 원본은 이 템플릿이다 |

두 PR 이 `docs/data-schema.md` 의 서로 다른 절을 고친다.
동작은 서로 기대지 않는다.
머지 순서가 바뀌면 그 파일의 글 충돌만 날 수 있다.

## 인터페이스와 데이터

### 라벨과 환경 변수

라벨 키는 두 개다.
`orch.dispatch` 는 dispatch id 다.
`orch.created` 는 컨테이너에만 붙이고, 값도 같은 dispatch id 다.
이미지에는 `orch.created` 를 넣지 않는다.
Docker 가 이미지 라벨을 컨테이너와 자식 이미지에 복사하기 때문이다.
볼륨 라벨은 복사되지 않으므로 볼륨은 `orch.dispatch` 만 쓴다.
값이 비어 있으면 어느 삭제 규칙에도 맞지 않는다.

환경 변수 이름은 `ORCH_DISPATCH_ID` 다.
작업 폴더 안에서는 래퍼가 살아 있는 dispatch 로 덮어 쓴다.
작업 폴더 밖에서는 사용자가 넣은 값도 지우지 않는다.

dispatch 를 찾는 기준은 이렇다.
현재 폴더의 실제 경로가 `skills/orch/scripts/lib/launch/launched.ts` 기록의 `worktree` 와 같거나 그 아래다.
기록 디렉터리는 `pathOf('state')` 아래 `launched-workers` 다.
루트는 `ORCH_DIR` 이고, 없으면 주 checkout 의 `.orch` 다(`lib/paths.ts` 의 `orchDir`).
id 문자는 `[\w.-]+` 라 파일 이름으로 쓸 수 있다.
래퍼는 이 함수와 같은 규칙으로 찾는다.
워크트리 안의 `.orch` 만 보면 `ORCH_DIR` 을 쓰는 저장소에서 기록이 안 보여 라벨이 빠진다.
같은 워크트리에 살아 있는 dispatch 가 하나일 때만 그 id 를 쓴다.
없거나 둘 이상이면 라벨을 붙이지 않고 진짜 `docker` 를 실행한다.
살아 있는지는 `skills/orch/scripts/lib/worker/worker-state.ts` 의 `isLive` 다.
래퍼는 후보 dispatch 마다 `orca orchestration worker-show` 로 행을 읽어 판정한다. 모든 Run 의 worker 목록은 읽는 데 수 초가 걸려 docker 명령을 늦춘다.

### 래퍼가 바꾸는 명령

대상은 `docker run`, `docker create`, `docker build`, `docker buildx build`, `docker volume create`, `docker compose` 다.
`run` 과 `create` 에는 `--label orch.dispatch=<id> --label orch.created=<id>` 를 더한다.
`build` 와 `buildx build` 에는 `--label orch.dispatch=<id>` 만 더한다.
`volume create` 에는 `--label orch.dispatch=<id>` 를 더한다.
`compose` 는 인자를 바꾸지 않고 `ORCH_DISPATCH_ID` 만 넣는다.
그 밖의 하위 명령은 인자를 바꾸지 않는다.
단독 실행 파일 `docker-compose` 는 이 래퍼의 대상이 아니다.

인자 경계를 알 수 없으면 라벨을 붙이지 않고 그대로 실행한다.
잘못된 라벨을 붙이는 쪽이 자원을 남기는 쪽보다 위험하기 때문이다.
표준 출력은 바꾸지 않는다.
래퍼는 자기 디렉터리를 PATH 에서 뺀 다음 `docker` 를 찾아 실행한다.
그래야 래퍼가 자기 자신을 다시 부르지 않는다.

성공(종료 코드 0) 뒤에만 생성 인덱스에 ID 를 더한다.
같은 ID 는 한 번만 둔다.
`run`, `create`, `build`, `buildx build`, `volume create` 는 명령이 만든 ID 를 조회해 적는다.
`compose` 는 실행 전후 ID 차이 가운데 이번 dispatch 라벨이 있는 것만 적는다.
Docker 가 성공한 뒤 ID 조회가 실패하면 표준 오류에 한 줄을 내고, Docker 종료 코드는 그대로 둔다.
그 자원은 인덱스에 없으므로 이미지 삭제 대상이 아니다.
`docker.sock` 을 직접 부르는 도구는 래퍼를 타지 않으며 스펙의 범위 밖이다.

공통 지시서가 안내할 compose 라벨은 세 곳이다.
서비스 `labels`, 빌드 `labels`, 이름 있는 볼륨 `labels` 에 `orch.dispatch=${ORCH_DISPATCH_ID:-}` 를 넣는다.
`orch.created` 는 compose 파일에 넣지 않는다.
안내 줄이 빠져도 래퍼는 환경 변수만 넘긴다.
빠진 줄은 REQ6 의 `라벨 없어 남김` 출력으로 찾는다.
doctor 에 새 검사는 두지 않는다.

### 생성 인덱스

경로는 `dirname(machineConfigPath())/docker-created/<dispatch>.json` 이다.
기본은 `~/.config/orch/docker-created/<dispatch>.json` 이고, `ORCH_MACHINE_CONFIG` 로 설정 파일을 바꾸면 그 파일의 디렉터리를 따른다.
`~/.cache/orch` 에 두지 않는다.
그 폴더는 지워져도 되는 값만 둔다(`skills/orch/scripts/lib/machine/machine.ts`).
인덱스를 잃으면 라벨만 남은 자식 이미지를 지키려고 이미지 회수를 포기해야 한다.

필드는 다음뿐이다.
정확한 스키마 문장은 구현 PR 이 `docs/data-schema.md` 에 추가한다.

| 필드 | 내용 |
| --- | --- |
| `dispatch` | dispatch id |
| `repo` | 주 checkout 의 실제 경로 |
| `worktree` | 워크트리의 실제 경로 |
| `daemon` | 자원을 만든 Docker 데몬의 ID(`docker info` 의 `ID`) |
| `resources.containers` | 컨테이너 ID |
| `resources.images` | 이미지 ID |
| `resources.volumes` | 볼륨 이름 |

한 저장소의 정리는 `repo` 가 그 주 checkout 인 인덱스만 본다.
다른 저장소의 자원은 그 저장소의 정리가 회수한다.
다른 머신의 Docker 와 기록은 보지 않는다.
지금 데몬의 ID 가 인덱스의 `daemon` 과 같을 때만 회수한다(코디네이터 결정 2026-12-18).
다르거나 ID 를 읽지 못하면 그 dispatch 를 건너뛰고 파일을 그대로 둔다.
`docker --context` 로 다른 데몬에 만든 자원을 이미 지운 것으로 보고 회수 근거를 잃지 않게 하기 위해서다.
인덱스 하나에는 데몬 하나의 자원만 적는다.
래퍼는 ID 를 읽지 못하거나 그 dispatch 의 인덱스가 다른 데몬의 것이면 라벨 없이 그대로 실행한다.

### 삭제 규칙

회수 시점은 둘이다.
워크트리를 지운 직후 그 dispatch 를 한 번 회수한다.
그 다음부터는 저장소 정리가 돌 때마다 다시 본다.
아직 일하는 dispatch 는 건너뛴다.
워크트리 디렉터리가 남아 있으면 건너뛴다.
끊긴 worker 처럼 워크트리를 남기는 경우(`heldDispatch`)는 디렉터리가 남아 있으므로 자원도 남는다.
judge 는 조회하지 않는다.
실행 중인 컨테이너가 워크트리 경로를 쓰면 `dockerWorktreeBlocker` 가 삭제를 막는다.
삭제가 거부되면 `remove-worktree.ts` 는 Docker 정리를 부르지 않는다.
이번 회수가 `docker rm -f` 로 지울 컨테이너는 그 사유에서 뺀다.
빼지 않으면 그 컨테이너가 워크트리를 붙잡아 실행 중인 라벨 컨테이너를 멈추지 못한다.
라벨이 없거나 이미지에서 복사된 `orch.dispatch` 만 있는 컨테이너는 지금처럼 막는다.
그 컨테이너는 지우지 않으므로, 경로를 쓰는 동안 워크트리도 남긴다.

끝난 dispatch 는 이렇게 본다.
워크트리 디렉터리가 없다.
그리고 그 dispatch 의 worker 행이 없거나, 있어도 `isLive` 가 아니다.
띄우기 기록이 `cleanup.state_days` 로 이미 옮겨졌어도 인덱스와 워크트리 부재가 있으면 끝난 것으로 본다.
그 기록은 워크트리가 없고, 끝나지 않은 행이 없고, 열린 PR 이 없을 때만 옮겨지기 때문이다(`cleanup/steps/state.ts` 의 `launchCandidates`).

컨테이너는 다음 중 하나일 때 `docker rm -f -v` 로 지운다.
실행 중이면 멈추고 지운다.

- 지금 규칙대로 compose `com.docker.compose.project.working_dir` 가 방금 지운 워크트리거나, 인덱스의 워크트리 경로인데 그 경로가 없다.
- `orch.created` 가 그 dispatch 와 같다.
- 인덱스에 그 컨테이너 ID 가 있고, `orch.dispatch` 가 그 dispatch 와 같다.

위 조건에 맞아도 여러 작업이 돌려 쓰는 compose 프로젝트의 컨테이너는 남긴다.
프로젝트 이름이 저장소 설정 `docker.shared_projects` 에 있거나, 같은 프로젝트를 폴더가 있는 다른 체크아웃의 실행 중 컨테이너가 쓰는 경우다.
compose 는 바뀌지 않은 컨테이너의 `working_dir` 표식을 처음 만든 워크트리 그대로 두기 때문이다. 2026-12-22 에 머지 뒤 정리가 다른 worker 가 쓰던 공용 슬롯의 컨테이너를 지웠다.
조건의 상세와 운영 설명은 `skills/orch/references/cleanup.md` 의 "Docker 자원 반납" 이 소유한다.

이미지가 복사한 `orch.dispatch` 만 있고 `orch.created` 도 없고 작업 폴더도 워크트리가 아니면 컨테이너를 지우지 않는다.

이미지는 다음을 모두 만족할 때만 지운다.
인덱스에 그 ID 가 있다.
`orch.dispatch` 가 비어 있지 않고 그 dispatch 와 같다.
남은 컨테이너가 그 이미지를 쓰지 않는다.
자식 이미지의 ID 는 인덱스에 없으므로 지우지 않는다.
부모 이미지를 지워도 BuildKit 자식 레이어는 남으므로, 자식 때문에 부모를 남기는 규칙은 두지 않는다.
`rmi` 가 실패하면 인덱스에 ID 를 남기고 다음 정리가 다시 시도한다.

볼륨은 `orch.dispatch` 가 비어 있지 않고 그 dispatch 와 같으며, 어떤 컨테이너도 마운트하지 않을 때 지운다.
인덱스에 없어도 라벨만으로 지운다.
볼륨 라벨은 이미지에서 복사되지 않기 때문이다.
라벨 없는 이름 있는 볼륨과 `docker run -v` 로 생긴 볼륨은 지금처럼 남긴다.

남은 컨테이너가 이미지를 쓰면 그 이미지는 남긴다.
그 컨테이너가 나중에 사라지면 다음 정리가 인덱스에 남은 미사용 이미지를 지운다.
빌드 캐시와 dangling 전역 정리는 호출하지 않는다.

### 정리 출력

긴 줄의 머리 형식은 지금과 같다.
dry-run 이면 `삭제` 대신 `지울 것` 이다.
기본 출력은 `sweepLine` 이 `dockerShortLine` 으로 바꾼 줄만 남긴다.
맞지 않는 Docker 줄은 버린다.
지금 정규식은 `이름 (id):` 의 공백 때문에 컨테이너 줄도 놓치고, 볼륨과 `라벨 없어 남김`과 요약은 종류에 없다.
구현은 아래 코드 블록의 줄을 짧은 출력으로 바꾼다.
삭제와 지울 것은 `REMOVED` 와 `WOULD-REMOVE` 다.
남김과 `라벨 없어 남김`은 `KEPT` 다.
요약 줄은 문장을 그대로 남긴다.
`--full` 은 긴 줄을 그대로 낸다.

```text
Docker 컨테이너 삭제 <이름> (<id 12자>): <근거>
Docker 이미지 삭제 <저장소>:<태그> (<id 12자>): <근거>
Docker 볼륨 삭제 <이름>: <근거>
Docker 이미지 남김 <저장소>:<태그> (<id 12자>): 컨테이너 <이름> 이 쓴다
Docker 볼륨 남김 <이름>: 컨테이너 <이름> 이 마운트한다
라벨 없어 남김 <저장소>:<태그> (<id 12자>) <크기>
Docker 회수 요약: 컨테이너 <개수> <크기>, 이미지 <개수> <크기>, 볼륨 <개수> <크기>. VM 디스크 파일은 줄지 않는다
```

크기를 모르면 그 항목만 `크기를 알 수 없음` 이다.
이미지 크기는 inspect 의 `Size`, 컨테이너 기록 크기는 `docker inspect -s` 의 `SizeRw`, 볼륨 크기는 `docker system df -v` 의 `UsageData.Size` 다.
`라벨 없어 남김` 은 이번에 지운 워크트리 컨테이너가 쓰던 이미지로 한정한다.
머신에 있는 라벨 없는 이미지를 모두 나열하지 않는다.
이 머신에서 빌드했는지는 inspect 의 `Identity` 로 본다. `Identity.Build` 가 있으면 빌드한 것이고, `Identity.Pull` 이 있으면 받아 온 이미지라 그 줄을 내지 않는다.
`Identity` 칸이 없는 옛 Docker 에서만 `RepoDigests` 가 비었는지로 본다. containerd 이미지 저장소는 직접 빌드한 이미지에도 `RepoDigests` 를 채운다.
이 판정은 알림 줄에만 쓰고 삭제 판단에는 쓰지 않는다.

### 대화 기록

루프는 `claudeProjectsDir()` 의 실제 경로만 본다.
`CLAUDE_CONFIG_DIR` 이 없으면 `~/.claude/projects` 다.
지금 Orca 프로필이 이 폴더를 가리키는 심볼릭 링크면 실제 경로로 한 번만 본다.
예전 프로필의 별도 폴더와 Codex 기록은 보지 않는다.

`findOrphanSessions` 는 작업 폴더가 사라진 기록을 모두 준다.
그 다음 orch 워크트리만 남긴다.
사라진 경로의 살아 있는 조상에서 `git rev-parse --path-format=absolute --git-common-dir` 가 `/.git` 으로 끝나는 주 checkout 을 찾는다.
그 루트 기준 상대 경로가 `worktrees/` 로 시작한다.
그 루트에 `.orch` 디렉터리가 있거나, `ORCH_DIR` 이 그 루트 안을 가리킨다.
경로와 저장소 조건이 둘 다 맞을 때만 orch 워크트리다.
`skills/orch/hooks/lib/worktree-path.ts` 의 `mainRepoRoot`, `repoUsesOrch` 와 같은 조건이다.
루프는 hook 파일을 import 하지 않고 같은 조건을 자기 모듈에 둔다.
주 checkout 을 찾지 못하거나 저장소가 orch 를 쓰는지 확인하지 못하면 지우지 않는다.
orch 를 쓰지 않는 Git 저장소는 `worktrees/` 아래 경로여도 승인 경로에 남는다.
개인 프로젝트와 임시 폴더 기록도 승인 경로에 남는다.
`launch-history.jsonl` 은 보존 기한 밖이라 삭제 근거로 쓰지 않는다.

나이는 `processItem` 이 이미 쓰는 방식이다.
조사 시각은 루프가 목록을 만든 시각이고, `newest_mtime` 이 보관 기간보다 오래되었는지 본다.
지우기 직전 `recheck` 가 작업 폴더가 다시 생겼는지, 조사가 끝난 뒤 기록이 더 쓰였는지를 본다.
둘 중 하나면 남긴다.
`findOrphanSessions` 는 `cwd` 가 없는 기록만 주고, `recheck` 도 `exists(cwd)` 만 본다.
워크트리 루트는 남고 `cwd` 였던 하위 디렉터리만 없어도 후보에 들어온다.
루프는 `processItem` 을 부르기 직전에 워크트리 루트를 다시 확인한다.
루트는 주 checkout 의 `worktrees/<저장소 디렉터리 이름>/<워크트리 이름>` 이다.
`skills/orch/hooks/lib/worktree-path.ts` 가 워크트리를 두는 자리와 같다.
그 디렉터리가 남아 있으면 지우지 않고 승인 경로에 남긴다.
워크트리 루트를 확인하지 못하면 지우지 않는다.
워크트리 디렉터리까지 없고 보관 기간이 지났으면 루프가 지운다.
워크트리가 사라진 지 30일이 넘어도 보관 기간이 지났으면 루프가 지운다.

### 디스크 알림

재는 값은 홈 폴더 `statfs` 의 `bavail * bsize` 다.
`skills/machine-cleanup/scripts/colima_trim.ts` 의 호스트 여유와 같은 값이다.
macOS 가 나중에 비울 수 있다고 표시하는 공간은 더하지 않는다.
machine-cleanup 보고서의 `df -h /System/Volumes/Data` 경로는 이번 설계에서 바꾸지 않는다.
홈 폴더가 그 볼륨에 있으면 두 숫자는 같다.
홈이 다른 볼륨이면 알림은 홈 기준만 본다.

기준 아래를 처음 본 루프의 주 Run 에 `sendNotice` 를 직접 부른다.
kind 는 `DISK-LOW` 다.
`notice-digest.ts` 의 `DIGEST_KINDS` 에 넣지 않으면 그 파일에 없는 kind 는 바로 간다.
`reporter` 의 `report` 는 쓰지 않는다.
그 함수는 직전 틱과 이유가 같으면 `sendNotice` 전에 돌아온다.
같은 기준 아래가 이어질 때 24시간 뒤 다시 보내지 못하게 된다.
주 Run 이 없으면 `state/loop.log` 에만 남기고, 보낸 시각은 갱신하지 않는다.
다음 루프가 주 Run 이 있고 24시간이 지났으면 보낸다.

보낸 시각은 머신 파일 `~/.cache/orch/disk-notice.json` 의 `sent_at` 이다.
이 파일은 지워져도 알림이 한 번 더 갈 뿐이라 캐시에 둔다.
파일 잠금은 `modules/file-lock.ts` 의 `withFileLock` 이다.
잠금을 잡은 루프만 시각을 읽고 갱신한다.
잠금을 못 잡아 `LockTimeout` 이 나면 보내지 않고 `state/loop.log` 한 줄만 남긴다.
`sent_at` 도 갱신하지 않는다.
잠금 파일을 만들거나 시각 파일을 쓰지 못하는 입출력 오류도 틱을 멈추지 않는다.
로그 한 줄만 남긴다.
알림을 보낸 뒤 시각을 쓰지 못하면 다음 틱이 다시 보낸다.
기준 위로 올라가도 시각은 지우지 않는다.
다시 기준 아래로 떨어져도 마지막 전송 후 24시간이 지나기 전에는 보내지 않는다.

### 머신 설정 키

키 이름을 `MACHINE_KEYS` 에 더하는 것만으로는 `orch config set --machine` 이 받지 않는다.
`machineSectionProblems` 는 `machine` 절의 값을 모두 boolean 으로 본다.
`unattended` 만 그 검사에 남긴다.
`session_keep_days` 는 양의 정수이거나 JSON `false` 다.
`disk_free_gb` 는 0 이상의 수다.
그 밖은 거절한다.
worker 는 그 명령을 호출하지 않는다.
값을 바꾸는 일은 사람이 하거나 코디네이터가 한다.

| 키 | 없을 때 | 끔 | 뜻 |
| --- | --- | --- | --- |
| `machine.session_keep_days` | 14 | JSON `false` | 대화 기록 보관 일수. 양의 정수만 받는다. 0 은 거절한다 |
| `machine.disk_free_gb` | 50 | 0 | 홈 폴더 여유 기준(GB). 0 이면 여유가 음수가 될 수 없어 알림이 나가지 않는다. 음수는 거절한다 |

### 루프에 두는 자리

`skills/orch/scripts/loop/orch-loop.ts` 의 틱에서 호출한다.
대화 기록 회수는 느린 틱이다.
기록 폴더 안 파일을 읽는 일이 빠른 틱의 질문 확인을 늦추지 않게 한다.
디스크 측정은 가볍다.
빠른 틱에서 무거운 검사 자리 확인 다음에 둔다.
`pipeline.slow_sec` 이 없으면 지금처럼 한 틱에 둘 다 돈다.
단계 파일은 `loop/steps/session-reclaim.ts` 와 `loop/steps/disk-notice.ts` 로 나눈다.
한 PR 에 함께 넣는다.

대화 기록 삭제는 머신에 하나다.
`~/.cache/orch/session-reclaim.lock` 을 잡은 루프만 지운다.
잠금을 못 잡으면 건너뛰고 `state/loop.log` 에 한 줄만 남긴다.

## 실패와 일관성

Docker 를 쓸 수 없으면 인덱스와 자원을 그대로 두고 회수만 건너뛴다.
나머지 정리는 계속한다.
삭제 명령이 실패하면 그 자원의 인덱스 항목을 남기고 이유 줄을 낸다.
이미 없는 자원이면 실패가 아니라 인덱스에서 뺀다.
다음 정리가 같은 규칙을 다시 적용한다.
지울 자원이 더 없으면 인덱스 파일을 지운다.
워크트리가 남아 있으면 파일은 남겨 다음 생성이 이어서 기록한다.
인덱스를 갱신하는 쓰기는 임시 파일에 쓴 뒤 같은 디렉터리에서 이름을 바꾼다.
같은 dispatch 인덱스는 파일 잠금으로 한 번에 한 정리만 고친다.

래퍼는 Docker 가 성공하기 전에 인덱스를 쓰지 않는다.
성공 뒤 조회가 실패하면 인덱스가 비어 이미지는 삭제되지 않는다.
그 경우 컨테이너는 `orch.created` 가 있으면 인덱스 없이도 다음 정리가 지운다.
이미지는 라벨만으로 지우지 않는다.
자식 이미지까지 지우는 쪽이 인덱스 한 건을 놓치는 쪽보다 나쁘기 때문이다.

대화 기록은 폴더 하나가 실패해도 다음 폴더를 계속 지운다.
실패한 경로는 로그에 남고 다음 루프가 `recheck` 부터 다시 본다.
디스크를 읽지 못하면 알림 없이 로그 한 줄만 남긴다.
알림 전송이 실패하면 `sent_at` 을 갱신하지 않아 다음 틱이 다시 보낸다.

배포 순서는 없다.
래퍼가 없는 머신에서는 라벨이 붙지 않아 지금과 같이 자원이 남고, REQ6 보고만 새 출력으로 나온다.
루프 PR 이 먼저 머지되어도 Docker 회수는 호출되지 않는다.
Docker PR 이 먼저 머지되어도 대화 기록 단계는 없다.

## 검증 전략

테스트는 함수를 직접 호출한다.
자식 프로세스로 정리 도구나 루프 전체를 띄우지 않는다.
Docker 와 파일 시스템, 시각, 알림 전송은 인자로 넣는다.
어느 경계를 확인할지만 적는다.
명령과 작업 순서는 plan 이 정한다.

| 요구사항 | 확인할 경계 |
| --- | --- |
| REQ1 | 작업 폴더 안팎의 argv 가 진짜 docker 에 넘어가는 인자. 작업 폴더 안이면 대상 명령에만 라벨이 있다. `ORCH_DIR` 이 있으면 그 루트의 `launched-workers` 를 본다 |
| REQ2 | compose 는 환경 변수만 바뀐다. 빈 라벨 자원은 삭제 목록에 없다 |
| REQ3 | dispatch 둘의 인덱스를 주고 한쪽만 회수하면 다른 쪽 ID 는 삭제 호출에 없다. 회수가 지울 실행 중 컨테이너는 워크트리 삭제를 막지 않고, 라벨 없는 마운트는 막는다 |
| REQ4 | 인덱스에 없는 자식 이미지 ID 와, `orch.created` 없는 바깥 컨테이너는 삭제 호출에 없다 |
| REQ5 | 남은 컨테이너의 이미지와 볼륨은 삭제 호출에 없고 남김 줄이 있다 |
| REQ6 | 이 머신에서 빌드한 라벨 없는 이미지는 남고 `라벨 없어 남김` 줄이 있다. 받아 온 이미지는 그 줄이 없다. `Identity` 가 있으면 그것으로, 없으면 `RepoDigests` 로 나눈다 |
| REQ7 | 요약 줄에 개수와 크기가 있다. apply 가 아니면 삭제 함수가 호출되지 않고 줄은 `지울 것` 이다. 짧은 출력에도 요약과 `라벨 없어 남김`이 남는다 |
| REQ8 | Docker 실패 뒤 같은 인덱스로 다시 회수하면 삭제 호출이 나간다. 워크트리 경로가 있으면 호출되지 않는다. `docker` 규칙이 비어 있어도 인덱스 회수는 호출된다 |
| REQ9 | runner 가 데몬 연결 실패를 주면 건너뜀 한 줄이고 예외가 아니다 |
| REQ10 | 보관 기간, 다시 생긴 작업 폴더, 조사 뒤 바뀐 mtime, `worktrees/` 가 아닌 경로, 작업 폴더가 있는 기록은 `processItem` 이 유지다. orch 를 쓰지 않는 저장소와, 주 checkout 이나 워크트리 루트를 확인하지 못한 기록은 삭제 함수를 부르지 않는다. 워크트리 루트 디렉터리가 남아 있으면 `cwd` 하위만 없어도 삭제 함수를 부르지 않는다 |
| REQ11 | 설정이 없으면 14, `false` 면 삭제 함수를 부르지 않는다. 키는 머신 설정 경로에서만 읽는다 |
| REQ12 | 삭제가 있으면 로그 줄에 개수와 크기가 있다 |
| REQ13 | 기준 아래의 첫 호출만 알림 함수를 부른다. 24시간 안의 두 번째 저장소 호출은 부르지 않는다. 기준 위에서는 부르지 않는다 |
| REQ14 | 회수 함수의 runner 호출에 build cache prune, 도구 캐시 삭제, 휴지통 삭제가 없다. 세션 단계는 `findOrphanSessions` 에 없는 경로와, 워크트리 루트가 남은 기록을 지우지 않는다 |

인자 경계를 모르는 명령은 라벨 없이 통과하는지도 REQ1 경계에서 본다.
래퍼가 PATH 에서 자기 디렉터리를 빼고 다음 `docker` 를 고르는지도 거기서 본다.
worker 셸의 PATH 에 래퍼가 실제로 보이는지는 구현 PR 의 확인 항목이다.
`worker-path.ts` 가 probe 하는 로그인 셸(`zsh -lc`)의 `command -v docker` 가 래퍼여야 한다.

## 결정

스펙 DECISION1 부터 DECISION17 은 스펙이 기준이라 여기에 다시 적지 않는다.
아래는 구현이 추측하면 동작이 갈리는 선택이다.

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 라벨 키와 환경 변수 | `orch.dispatch`, 컨테이너 전용 `orch.created`, 환경 변수 `ORCH_DISPATCH_ID` | 작성자 | 이미지 라벨은 자식에게 복사된다. 컨테이너에만 붙는 키로 사람이 밖에서 띄운 컨테이너를 구분한다. 빈 값은 삭제하지 않는다 |
| DECISION2 | 생성 인덱스 위치 | 머신 설정 디렉터리의 `docker-created/<dispatch>.json` | 작성자 | 저장소 `launched-workers` 는 `cleanup.state_days` 로 옮겨져 Docker 가 오래 꺼지면 REQ8 의 이미지 근거가 사라진다. 캐시 폴더는 지워져도 되는 값만 둔다 |
| DECISION3 | 래퍼 위치와 해석 실패 | `~/.local/bin/docker`. 원본은 `skills/orch/bin/docker-label`. 인자 경계를 모르면 라벨 없이 통과 | 코디네이터 대리 2026-12-18 | `install-cli` 와 같은 폴더와 `~/.zshenv` 안내를 쓴다. 원본 위치는 구현 중 코디네이터가 정했다. 원본을 플러그인 루트 `bin/` 에 두면 ADR-004 를 바꿔야 하고 모든 Claude 세션의 docker 가 래퍼를 거친다. 잘못된 라벨은 회수 대상이 되고, 빠뜨린 자원은 삭제되지 않는다 |
| DECISION4 | 이미지와 볼륨의 삭제 근거 | 이미지는 인덱스 ID 와 비어 있지 않은 라벨이 둘 다 있을 때만 지운다. 볼륨은 비어 있지 않은 라벨이면 지운다 | 작성자 | 이미지는 라벨이 복사되고 볼륨은 복사되지 않는다. 인덱스만 믿으면 조회 실패 자원을 지우고, 라벨만 믿으면 자식 이미지를 지운다 |
| DECISION5 | 끝난 dispatch | 워크트리가 없고 `isLive` 가 아니면 회수한다. judge 는 보지 않는다 | 작성자 | 정리 도구가 이미 `worker-state.ts` 로 일함과 끝남을 나눈다. 워크트리를 남기는 끊김은 디렉터리가 있어 회수되지 않는다 |
| DECISION6 | 루프 단계 자리 | 대화 기록은 느린 틱, 디스크 알림은 빠른 틱. 삭제는 머신 잠금 하나 | 작성자 | 기록 폴더 탐색은 질문 확인을 늦춘다. 디스크 측정은 가볍다. 기록 폴더와 디스크는 머신에 하나다 |
| DECISION7 | 로컬 빌드와 디스크 값 | 로컬 빌드는 inspect 의 `Identity.Build` 가 있는 이미지다. `Identity` 칸이 없는 옛 Docker 에서는 `RepoDigests` 가 빈 이미지다. 디스크는 홈 `statfs` 의 `bavail` 이다 | 코디네이터 대리 2026-12-18 | 구현 중 실측으로 바꿨다. Docker 29 의 containerd 이미지 저장소는 직접 빌드한 이미지에도 `RepoDigests` 를 채워, 빈 값으로는 로컬 빌드를 찾지 못한다. Docker 28 이후의 `Identity` 는 받아 온 것(`Pull`)과 빌드한 것(`Build`)을 나눈다. machine-cleanup 의 `isConfigured` 는 그 값이 설정 ref 와 같은지만 보고, 빈 값을 로컬 빌드로 나누지 않는다. 보고서의 고정 경로는 이번 범위 밖이다 |
| DECISION8 | 모듈을 나누지 않음 | 정리 모듈과 루프 단계에 둔다. ADR 은 만들지 않는다 | 작성자 | 분리 신호 가운데 수명만 다르고, 그 차이는 인덱스 디렉터리로 해결된다. 제품 정책은 스펙 결정 표가 기준이라 ADR 로 복사하지 않는다 |

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | Docker 라벨과 회수 | REQ1, REQ2, REQ3, REQ4, REQ5, REQ6, REQ7, REQ8, REQ9, REQ14 | - |
| 2 | 대화 기록 회수와 디스크 알림 | REQ10, REQ11, REQ12, REQ13, REQ14 | - |

REQ14 는 두 PR 이 각자 자기 범위에서 지킨다.
앞 PR 은 없다.
어느 쪽을 먼저 머지해도 된다.
스펙 DECISION5 와 같다.
이 설계 PR 에는 계획 폴더를 넣지 않는다.
