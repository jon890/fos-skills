# mac-cleanup 컨테이너 런타임 기술 설계

스펙: [spec.md](spec.md). 런타임, VM 디스크 파일, context, 엔드포인트 같은 낱말의 뜻은 [스펙의 "이 문서에서 쓰는 말"](spec.md#이-문서에서-쓰는-말)에 있다.

정리 스킬은 Colima 만 알았고 `docker` 명령을 현재 context 하나로만 불렀다. 이 설계는 런타임마다 다른 값을 표 하나에 모으고, 조사, 켜기, 삭제, 회수가 그 표를 따르게 한다.

코드는 `skills/machine-cleanup/scripts/` 아래에 있다. 명령마다의 사용법과 종료 코드는 각 파일의 머리 주석이 원본이고, 런타임별 값은 [런타임 표](../../../../skills/machine-cleanup/references/runtimes.md)에 있다. 스킬 하나 안의 변경이라 ADR(기술 결정 기록)은 쓰지 않았다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `container_runtimes.ts` 가 런타임 표와 `docker context ls` 로 런타임별 줄과 조사 파일(JSON)을 낸다 |
| REQ2 | 표에 맞지 않는 unix 소켓은 `unknown`, ssh 와 tcp 는 `remote` 로 분류한다. 삭제 명령은 이 맥의 unix 소켓이 아니면 지우기 전에 끝난다 |
| REQ3 | 꺼진 런타임 줄에 켜는 명령을 낸다. `runtime_start.ts` 가 승인된 하나를 켜고 준비를 기다린다 |
| REQ4 | 소켓의 심볼릭 링크를 풀어 context 를 합친다. 런타임별 docker 호출에 `--context` 를 붙이고, 현재 context 설정은 바꾸지 않는다 |
| REQ5 | `runtime_reclaim.ts` 가 런타임 표의 `회수` 값으로 방법을 고른다 |
| REQ6 | `SKILL.md` 와 `targets.md` 는 런타임 표만 가리킨다. `survey_system.ts` 에 있던 Colima 전용 절은 뺐다 |
| REQ7 | 스킬의 5단계가 보고 항목 세 가지를 요구한다. 확보량, 디스크 파일의 전후 크기(참고), 정리하지 않은 런타임이다 |

## 책임과 경계

런타임마다 다른 값은 `container_runtimes.ts` 의 `RUNTIMES` 표와 그 옆의 함수들이 갖는다. Java 로 빗대면 enum 이고, 나머지 스크립트는 그 enum 을 받는 서비스다.

| 하는 일 | 파일 | 이 파일이 정하는 것 |
| --- | --- | --- |
| 감지와 분류 | `container_runtimes.ts` | 런타임 표, 켜짐 여부, 합친 context |
| 켜기 | `runtime_start.ts` | 기다리는 시간 120초 |
| 켜진 런타임 조사 | `survey_docker.ts` | 런타임별 조사 파일의 이름 |
| 이미지와 빌드 캐시 삭제 | `docker_cleanup.ts` | 삭제 명령, 맥 밖 엔진의 거부 |
| volume 삭제 | `delete_volumes.ts` | 삭제 직전의 재확인, 맥 밖 엔진의 거부 |
| 디스크 회수 | `runtime_reclaim.ts` | 회수 결과의 출력 |

이미 있던 이미지와 volume 조사에는 `--context` 를 더했다. Colima 의 `fstrim` 반복(`colima_trim.ts`)은 이 작업에서 고치지 않고 부르기만 한다. 그 뒤 2026-12-10 에 `fstrim` 을 돌릴 VM 안의 경로를 프로필마다 따로 정하도록 바꿨다.

## 인터페이스와 데이터

### 조사 파일

스크립트는 앞 단계가 쓴 파일을 받아 일한다.

- **런타임 목록 파일**: `container_runtimes.ts --json-out FILE` 이 쓴다. 켜기, 조사, 이미지와 빌드 캐시 삭제, 회수가 이 파일과 런타임 ID 를 받는다.
- **런타임별 조사 파일**: `survey_docker.ts` 가 이미지와 volume 마다 쓴다. volume 삭제가 volume 조사 파일을 받는다.

조사할 때의 context 가 런타임 목록 파일과 volume 조사 파일에 남아 있어, 조사한 엔진과 지우는 엔진이 달라지지 않는다.

런타임의 상태는 셋이다.

- `running`: `docker --context <이름> info` 가 성공했다.
- `stopped`: 설치됐지만 응답이 없다.
- `unresponsive`: 표에 없는 엔진이나 맥 밖의 엔진이 응답하지 않는다. 켜는 명령을 몰라 건드리지 않는다.

### 기존 출력과의 호환

`--context` 를 주지 않으면 기존 조사와 volume 삭제는 전과 똑같이 돈다. `context` 필드와 `## context: 이름` 줄은 `--context` 를 줬을 때만 더해진다. 그래서 배포 순서에 제약이 없다.

## 실패와 일관성

- **하나가 실패해도 계속한다.** 런타임 하나를 켜지 못하거나 조사하지 못해도 나머지를 계속한다. 조사는 실패를 그 런타임 줄에 적고, 끝에 종료 코드 1 로 알린다.
- **docker 명령이 없을 수 있다.** 이때는 설치 흔적만으로 런타임을 낸다. 켜짐은 `docker info` 성공이라 모두 꺼진 것으로 나온다. 알 수 없는 런타임과 맥 밖의 엔진은 context 로만 알 수 있어 보이지 않는다.
- **삭제는 확인되지 않으면 하지 않는다.** 어느 엔진인지 읽은 뒤에만 지운다. 이 맥의 unix 소켓이 아니거나 주소가 비었으면 거부한다.

## 검증 전략

테스트는 실제 런타임을 켜거나 지우지 않는다. 가짜 `docker`, `colima`, `orb`, `open`, `du` 와 임시 홈을 쓴다.

| REQ | 확인하는 것 |
| --- | --- |
| REQ1 | 런타임을 각각 또는 함께 둔 홈에서 런타임별 줄과 조사 파일. 실제 맥에서도 읽기 전용으로 한 번 돌렸다 |
| REQ2 | 알 수 없는 소켓의 줄과 "사용자 몫" 문구. ssh, tcp context 로 삭제를 부르면 거부하고 `volume rm` 호출이 없다 |
| REQ3 | 꺼진 런타임 줄의 켜는 명령. 준비되지 않는 가짜 런타임이면 제한 시간 뒤 "켜지 못함" 과 종료 코드 1 |
| REQ4 | 런타임별로 나뉜 출력, 합쳐진 context, 승인한 context 로만 가는 삭제. 테스트 앞뒤로 `~/.docker/config.json` 이 같다 |
| REQ5 | Colima 에서만 `fstrim`, 나머지는 전후 크기 줄이나 회수하지 않았다는 줄 |
| REQ6, REQ7 | 스킬 문서를 읽는 테스트. 런타임 이름의 자리, 런타임 표와 코드의 값, 보고 항목 세 가지 |

## 결정

되돌리기 쉬운 기술 판단이라 작성자가 권장안으로 정했다. 여기의 번호는 스펙의 DECISION 번호와 따로 센다.

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | `colima_trim.ts` 를 모든 런타임용으로 넓힐까 | 넓히지 않는다. `runtime_reclaim.ts` 가 부른다 | 작성자 | `fstrim` 과 재시도 전용이라 테스트와 종료 코드가 굳어 있다. 다른 두 런타임은 회수 명령이 없어 공통 코드가 거의 없다 |
| DECISION2 | context 를 넘기는 방법 | 스크립트의 `--context NAME` 을 `docker --context NAME` 으로 넘긴다 | 작성자 | 현재 context 설정을 바꾸지 않는다. 환경변수 `DOCKER_CONTEXT` 도 효과는 같지만 호출 기록에 남지 않아 테스트가 어렵다 |
| DECISION3 | volume 을 지울 context | volume 조사 파일에 적힌 `context` 를 쓴다. 적혀 있지 않은 옛 파일은 현재 context 로 읽는다 | 작성자 | 조사한 런타임과 지우는 런타임이 달라지지 않는다 |
| DECISION4 | 이 맥 밖의 엔진인지 가리는 방법 | `docker context inspect` 로 실제 주소를 읽는다. unix 가 아니거나 비면 거부하고, 읽지 못하면 실패로 끝낸다 | 작성자 | 삭제 도구는 모르면 지우지 않는다. 스펙 DECISION9 를 지킨다 |
| DECISION5 | 런타임 ID | `docker-desktop`, `orbstack`, `colima:<프로필>`, `unknown:<context>`, `remote:<context>` | 작성자 | 사용자에게 묻는 묶음 이름과 명령 인자가 같은 글이 된다 |
| DECISION6 | 이미지와 빌드 캐시 삭제 | `docker_cleanup.ts` 가 런타임 목록 파일과 런타임 ID 를 받아 그 context 로만 보낸다. 문서에는 `docker rmi` 를 직접 쓰지 않는다 | 작성자 | 문서 규칙만으로는 조사 뒤 context 가 바뀌거나 런타임을 잘못 고른 것을 막지 못한다 |
| DECISION7 | context 이름은 맞는데 다른 엔진을 가리킬 때 | 소켓이 맞는 context 만 그 런타임의 것으로 본다. 아니면 그 런타임을 꺼짐으로 표시하고, 켜지 않고, 이유를 적는다 | 작성자 | 이름만 보면 원격 엔진이 로컬 런타임의 정리 후보로 보인다 |
| DECISION8 | 런타임별 조사 파일의 이름 | 읽기 쉬운 ID 조각에 ID 전체의 해시 8자리를 붙인다 | 작성자 | `foo+bar` 와 `foo_bar` 가 같은 이름이 되면 한 파일이 다른 런타임의 조사를 덮는다 |
| DECISION9 | `survey_system.ts` 의 Docker 절 | 뺀다 | 작성자 | 현재 context 하나와 Colima 만 봤다. 런타임별 조사는 `container_runtimes.ts` 가 한다 |
| DECISION10 | 켜졌다고 보는 기준 | `docker --context <이름> info` 의 성공(15초 제한) | 작성자 | 소켓 파일은 런타임이 꺼져도 남을 수 있고, `colima status` 는 Colima 만 안다 |

DECISION4 에서 `--context` 를 주지 않으면 `DOCKER_CONTEXT`, 그다음 `DOCKER_HOST` 순서로 지울 엔진의 주소를 찾는다. docker 도 이 순서로 고른다.

## 도메인 규칙

해당 없음: 스펙이 정한 대로 스킬 하나의 내부 절차와 스크립트만 바뀐다.
