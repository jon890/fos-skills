# 컨테이너 런타임

런타임마다 다른 값은 이 표 한곳이 소유한다. `SKILL.md` 와 `targets.md` 는 런타임 이름을 쓰지 않고 이 표를 가리킨다.
코드의 원본은 `scripts/container_runtimes.ts` 의 `RUNTIMES` 다. 런타임을 더하려면 `RUNTIMES` 와 그 옆 함수(`socketsOf`, `contextOf`, `diskOf`, `startOf`), 이 표를 함께 고친다. `tests/runtimes-doc.spec.ts` 가 둘을 대조한다.
`<프로필>` 은 Colima 프로필 이름이고, 프로필마다 런타임 하나로 다룬다.

## 직접 지원하는 런타임

| id | 런타임 | 설치 흔적 | 소켓 | context | VM 디스크 파일 | 켜는 명령 | 회수 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `docker-desktop` | Docker Desktop | `Docker.app`, `~/Library/Containers/com.docker.docker` | `~/.docker/run/docker.sock`, `~/.docker/desktop/docker.sock` | `desktop-linux` | `~/Library/Containers/com.docker.docker/Data/vms/0/data/Docker.raw` | `open -a Docker` | `disk-size` |
| `orbstack` | OrbStack | `OrbStack.app`, `~/.orbstack`, `orb` 명령 | `~/.orbstack/run/docker.sock` | `orbstack` | `~/.orbstack/data/data.img` | `orb start` | `disk-size` |
| `colima:<프로필>` | Colima | `~/.colima/_lima/_disks` 의 디스크 디렉터리, `~/.colima/<프로필>/colima.yaml`, `colima` 로 시작하는 context | `~/.colima/<프로필>/docker.sock` | `colima-<프로필>`(default 프로필은 `colima`) | `~/.colima/_lima/_disks/colima-<프로필>/datadisk`(default 프로필은 `colima`) | `colima start -p <프로필>` | `fstrim` |

## 표에 없는 엔진

| id | 무엇인가 | 조사 | 정리 | 디스크 회수 |
| --- | --- | --- | --- | --- |
| `unknown:<context>` | 표의 소켓에 맞지 않는 이 맥의 unix 소켓(Rancher Desktop, Podman 등) | docker CLI 로 한다 | docker CLI 로 한다. 켜는 명령을 몰라 꺼져 있으면 건드리지 않는다 | 하지 않는다. 사용자 몫으로 보고한다 |
| `remote:<context>` | ssh, tcp 엔드포인트. 이 맥 밖의 엔진이다 | 크기(`docker system df`)만 보인다 | 승인 묶음과 삭제 대상에 넣지 않는다. `delete_volumes.ts` 도 종료 코드 5 로 거부한다 | 해당 없음 |

같은 소켓을 가리키는 context 는 런타임 하나로 합쳐 보인다. Docker Desktop 의 `default` 와 `desktop-linux` 가 그 예다.

## 회수 방법

`scripts/runtime_reclaim.ts` 가 표의 `회수` 값으로 방법을 고른다.

| 값 | 방법 | 보고 |
| --- | --- | --- |
| `fstrim` | `scripts/colima_trim.ts` 를 프로필과 함께 부른다. 종료 코드 0/1/2 는 그 스크립트의 것이다 | 호스트 확보량을 출력한다 |
| `disk-size` | trim 명령이 없다. 1단계 조사 때(`container_runtimes.ts` 가 쓴 파일)와 지금의 디스크 파일 점유 크기(`du`)를 비교만 한다. 덜 줄었어도 재시도하지 않는다 | 줄지 않았으면 런타임이 비동기로 줄인다는 문구를 낸다 |
| `none` | 회수하지 않는다 | 사용자 몫이라고 보고한다 |

### `fstrim`

VM 안에서 trim 하는 마운트는 프로필로 정한다. default 프로필은 `/mnt/lima-colima` 이고, 다른 프로필은 `/mnt/lima-colima-<프로필>` 이다.
**volume 을 지운 직후 이어서 돌리면 trim 이 덜 될 수 있다.** 스크립트가 남은 차이를 재서 100초 안에서 다시 시도한다.
종료 코드 2 면 남은 차이를 사용자에게 보고한다.

### `disk-size`

두 런타임은 지운 만큼 디스크 파일을 스스로 줄인다. 디스크 파일은 희소 파일이라 `ls` 크기가 아니라 `du` 점유 크기로 잰다.
