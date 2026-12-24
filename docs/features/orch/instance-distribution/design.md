# 여러 인스턴스에 일을 나누는 기술 설계

스펙: [spec.md](spec.md)

새 서비스를 두지 않는다. [두 맥 협업 설계](../multi-mac/design.md)의 경계 판정과 기능 인계, [맥 전체 부하 설계](../machine-load/design.md)의 맥 상태, worker 대기 목록, 원격 실행을 넓힌다.
PR 은 스펙 DECISION21 의 순서대로 넷이다. 아래 절마다 PR1 부터 PR4 까지를 붙인다. PR1 부터 PR3 까지는 머지됐고, PR4 는 사람 없는 원격 인스턴스가 결정이 남은 단계도 받고 질문을 맥으로 전하는 일이다.
PR4 는 PR3 이 만든 되돌림(`--return`)을 사용자가 원할 때의 가져오기로만 남기고, 질문은 "질문 전달(PR4)" 절의 메시지로 오간다.
PR2 는 [이슈 추적](../issue-tracking/design.md)의 `lib/issues.ts`(이슈 만들기와 맡음) 구현 PR 이 먼저 머지돼야 시작한다. 이 기능은 그 모듈에 분배용 진입점 하나만 더한다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ9 | PR1. `slot/remote-run.ts` 의 원격 셸 본문에 Gradle 준비(JDK 확인, 빌드 설정 해시별 `GRADLE_USER_HOME`, 데몬 끔)와 Playwright 브라우저 리비전 확인을 더한다. 준비 실패는 지금처럼 종료 코드 70 이라 맥 대기열로 되돌아온다. macOS 전용 검사는 기존 `heavy.local_only` 가 맥에 남긴다 |
| REQ10 | PR1. 저장소 설정 `remote` 절에 `jdk`, `browsers` 키를 더하고, `orch doctor` 의 `REMOTE-READY` 목록이 두 값을 낸다 |
| REQ1 | PR2. 상주 루프의 새 단계 `loop/steps/distribute.ts` 가 대기 목록에서 등록 뒤 `distribute.wait_min`(기본 10분)이 지난 기능을 골라 `lib/distribute.ts` 로 인계하고 주 Run 에 알린다. 인계 기록이 남으면 그 기능의 대기 항목을 모두 뺀다 |
| REQ2 | PR2. `core/distribute.ts` 의 순수 함수가 후보 순서(저장소 설정, 없으면 머신 설정)와 인스턴스별 상한으로 첫 인스턴스를 고른다. 상한은 머신 폴더의 넘김 장부로 맥 전체에서 센다 |
| REQ3 | PR2. 머신 설정 `distribute` 절(인스턴스 목록과 순서, 상한, 대기 시간)과 저장소 설정 `distribute` 절(켜기, 쓸 인스턴스)을 더한다. 후보는 두 맥 경계가 그 저장소에 허용하고 저장소 경계 설정에 등록한 상대와의 교집합이다 |
| REQ4 | PR2. 새로 띄우는 `launch` 요청만, 그 기능에 일하는 worker 가 없고 워크트리가 깨끗하며 다른 인스턴스에서 넘겨받은 기능이 아닐 때만 넘긴다. 거른 이유는 대기 항목에 적어 이유가 바뀔 때만 알린다 |
| REQ5 | PR2. 분배를 켠 저장소의 상주 루프가 틱마다 기존 `orch board handoff --sync` 를 부른다. 받은 기능은 주 Run 에 알린다. 인계 메시지에 지시서 본문이 있으면 그 본문으로 띄우고, 없으면 그 코디네이터가 이슈와 기준 브랜치의 스펙을 읽어 지시서를 쓴다. 띄우기는 그 인스턴스의 상태 판단, 상한, 대기 목록을 그대로 거친다 |
| REQ6 | PR2. 이슈가 없으면 `lib/issues.ts` 의 분배용 진입점 `ensureIssueForDistribution` 으로 만들고 맡은 뒤 넘긴다. 브랜치가 없으면 브랜치 없는 인계를 보낸다 |
| REQ7 | PR2. 루프가 넘긴 인계 기록에 처음 기록한 시각, 다시 보낸 시각, 알린 시각을 두고 30분마다 다음 행동을 한 번씩 한다 |
| REQ8 | PR2. 새 명령 `orch distribute status` 가 넘김 장부로 인스턴스마다 넘겨 두고 끝나지 않은 기능과 상한을 낸다. 같은 수를 `orch status` 의 `DISTRIBUTE` 줄에도 보인다 |
| REQ18 | PR4. `core/distribute.ts` 의 `pickInstance` 에서 사람 없는 인스턴스의 단계 조건(`needs-decision`)을 뺀다. 후보는 상한과 REQ4 의 조건만으로 고른다. 기능 단계, 스펙 확인, 기술 설계, 작은 고침 여부를 읽는 코드(`decided`, `hasDesignSection`, `isLoopNone`)도 지운다. 머신 설정 인스턴스 항목의 `unattended` 키는 옛 설정을 깨지 않게 받기만 하고 쓰지 않는다. 지시서 본문(`specs` 칸)은 지금처럼 모든 자동 인계에 담는다 |
| REQ11 | PR3. 원격 인스턴스 Orca 서버를 맥 Orca 에 환경으로 등록하고(준비 목록), 그 위에 Claude 코디네이터 세션을 띄운 뒤 그 세션 안에서 `orch loop start` 를 부른다. 맥 쪽 경계 훅과 래퍼의 조회 차단은 바꾸지 않는다 |
| REQ12 | PR3 의 되돌림을 PR4 가 대신한다. 원격 인스턴스 코디네이터가 새 명령 `orch relay ask <항목>` 으로 결정 블록이나 스펙 확인 요청을 그 기능을 넘긴 맥에 `[orch 질문]` 메시지로 보낸다. 기능과 worker 는 그대로 두고, 질문한 worker 는 상주 루프의 수락 답으로 기다린다. 맥은 `--sync` 가 받아 승인 카드를 올리고 코디네이터에게 알리며, 맥 코디네이터가 사용자에게 물은 뒤 `orch relay answer` 로 답을 보낸다. 원격 쪽 `--sync` 가 받은 답을 질문한 worker 에게 전한다. 되물음은 같은 질문 번호의 다음 버전(`rev`)으로 오간다 |
| REQ13 | PR3 의 머지 전 검사와 루프 자동 머지를 그대로 쓴다. 검사가 사람 판단으로 보류하면 PR4 부터는 `--return` 대신 `orch relay ask` 로 맥에 묻는다. 코드 변경은 없고 사람 없는 인스턴스 안내(`orch relay --help`)만 바뀐다 |
| REQ19 | PR4. 질문, 답, 받음, 닫힘, 가져오기를 두 맥 인계와 같은 Orca 메시지(`orchestration send --on`, 경계 래퍼 통과)로만 보낸다. 메시지 꼴은 새 `core/relay.ts` 가, 처리는 기존 `--sync` 가 맡는다. 질문 번호는 받은 인계 번호 뒤에 순번을 붙여(`<인계 번호>-q<n>`) 어느 기능의 몇째 질문인지 알아본다 |
| REQ20 | PR4. 질문 기록(`state/relay/<질문 번호>.json`)에 보낸 시각, 다시 보낸 시각, 받음 회신 시각을 둔다. 상주 루프의 새 `relaySyncTick` 이 분배 설정과 관계없이 `--sync` 와 `relayTick` 을 불러, 30분 뒤 한 번 다시 보내고 그 뒤 30분에도 회신이 없으면 원격 보드 항목에 맥 무응답을 표시한다. 주소 변경을 받으면 끝나지 않은 질문과 답을 새 주소로 다시 보낸다. 같은 번호, 버전, 해시의 메시지가 다시 오면 기록과 카드를 새로 만들지 않고 받음만 다시 보낸다. 다시 띄운 worker 가 같은 결정을 다시 물으면 같은 번호를 쓴다. 넘김 장부는 이슈가 닫힐 때까지 그 기능을 세므로 답을 기다리는 기능도 상한을 차지한다 |
| REQ21 | PR4. `orch relay ask` 와 `orch relay answer` 가 보내기 전에 본문을 비공개 낱말 검사에 넣고, 걸리면 보내지 않고 걸린 자리를 내며 1 로 끝난다. 코디네이터가 풀어 쓴 뒤 다시 부른다. 두 번째도 걸리면 `ask --fallback` 은 고정 문장 알림만 보내고, `answer` 는 원격 인스턴스 세션에서 답하라는 안내 줄을 낸다 |
| REQ22 | PR4. 맥의 `--sync` 가 질문을 받으면 승인 카드 `relay-<질문 번호>` 를 `[원격 <환경>]` 제목으로 올리고, `orch relay answer` 가 답을 보낸 뒤 그 카드를 닫는다. 원격 쪽 `orch relay ask` 는 전한 worker 질문을 닫은 질문 기록에 적어 결정 필요로 세지 않게 하고, 보드 항목의 첫 미완료 단계를 `wait "맥에 질문을 전하고 답을 기다린다"` 로 바꾼다. 그 항목의 마지막 열린 질문이 닫히면 원래 상태로 돌린다 |
| REQ23 | PR4. 원격 인스턴스 세션에서 사용자가 직접 답하면 원격 코디네이터가 worker 에게 전하기 전에 `orch relay close <번호>` 로 기록을 닫고 `[orch 질문 닫힘]` 을 보낸다. 질문 기록은 잠금 안에서 `open` 에서 한 번만 바뀌고, 바꾼 쪽만 worker 에게 답을 전한다. 닫힌 뒤 온 다른 답은 적용하지 않고 받음 회신에 `already-closed` 를 담아 보낸 쪽이 사용자에게 알린다 |
| REQ24 | PR4. 맥 코디네이터가 `orch board handoff --pull <인계 번호>` 로 `[orch 가져오기]` 를 보낸다. 넘김 장부의 그 줄이 끝나지 않았을 때만 보낸다. 원격 쪽 `--sync` 가 열린 질문을 닫은 뒤 PR3 의 되돌림 순서(worker 멈춤, 진행 중 커밋, 비공개 낱말 검사, push, 원래 맥으로 인계)를 돌린다. 되돌아온 기능은 받은 기록이 있으므로 분배 판단이 `received` 로 다시 넘기지 않는다 |
| REQ14 | PR3. orch 코드 변경 없음. 계정, 자원 상한, 접근 차단, 주소 제한은 준비 목록으로 인스턴스를 맡은 저장소의 메인 세션에 요청한다 |
| REQ15 | PR3. 머신 설정 `machine.unattended` 가 참이면 `capacity.worker_max` 기본값을 3 으로 둔다. `lib/memory.ts` 가 Linux 의 `/proc/meminfo` 와 계정 cgroup 의 메모리 상한을 읽어 worker 띄우기와 검사 대기열이 맥과 같은 메모리 기준을 쓴다. 띄우기는 `capacity.launch_cpu` 를 적었을 때만 CPU 여유도 본다 |
| REQ16 | PR3. 원격 인스턴스 Orca 의 자동 시작(준비 목록)이 코디네이터 세션을 다시 띄운다. 새 세션의 루프가 시작하거나 주 Run 의 코디네이터 터미널이 바뀌면, 끝나지 않은 받은 인계의 원래 맥에 새 주소를 적은 다시 떴다는 메시지를 보낸다. 맥은 그 상대를 환경으로 알아보고 주소를 스스로 바꾼다(DECISION16) |
| REQ17 | PR3. orch 코드 변경 없음. 계정 로그인은 준비 목록에 적고, worker 띄우기는 지금처럼 Orca 계정 관리가 고른 계정을 쓴다 |

## 책임과 경계

| 모듈 | 소유와 호출 방향 |
| --- | --- |
| `slot/remote-run.ts`(PR1) | 원격 셸 본문과 결과 구분. Gradle 과 브라우저 준비를 더하고, 준비 실패를 지금처럼 종료 코드 70 으로 낸다 |
| `core/remote.ts`, `core/config.ts` 의 `REMOTE_KEYS`(PR1) | `remote` 절 판정. `jdk`, `browsers` 키 검사를 더한다 |
| `doctor/orch-doctor.ts`(PR1) | `REMOTE-READY` 목록에 JDK 와 브라우저 줄을 더한다 |
| `core/distribute.ts`(PR2, 새 모듈) | 파일과 네트워크를 쓰지 않는 판단. 설정 판정, 대기 시간이 지났는지, 넘길 수 있는지와 이유, 인스턴스 고르기, 다시 보내기와 알리기 시각 |
| `lib/distribute.ts`(PR2, 새 모듈) | 설정, 대기 목록, 보드, 인계 기록, 넘김 장부, 이슈 상태를 읽어 판단 함수에 넘기고 인계를 실행한다. 인계는 `board/board-handoff.ts` 의 송신 함수를, 이슈는 `lib/issues.ts` 를 부른다 |
| `lib/handoff-ledger.ts`(PR2, 새 모듈) | 머신 폴더의 넘김 장부와 그 잠금을 소유한다. `lib/distribute.ts` 와 `board-handoff.ts` 가 함께 부르고, 이 모듈은 둘을 부르지 않는다 |
| `loop/steps/distribute.ts`(PR2, 새 단계) | 빠른 틱의 `launch-queue` 단계 뒤에서 `--sync` 와 분배 판단을 한 번씩 부르고 알림을 주 Run 에 보낸다 |
| `distribute/distribute-status.ts`(PR2, 새 명령), `lib/commands.ts` | `orch distribute status` 의 출력과 명령 등록 |
| `board/board-handoff.ts`, `lib/handoff-records.ts`(PR2, PR3) | 송신 함수를 내보내고(루프가 부른다), 브랜치 없는 인계, 상대 여럿, 기록의 시각 칸, 인계 준비 표시(`--prepare`), `--return`, 자동 인계의 지시서 본문 칸(`specs`)을 더한다. 인계 순서와 맡음 판정은 바꾸지 않는다 |
| `lib/multi-mac-policy.ts`(PR2) | 저장소 경계 설정의 상대를 목록으로 넓히고 머신 정책의 같은 저장소 규칙 여럿을 받는다. 판정 규칙(send 하나만, 회사 저장소 막음, 비공개 낱말)은 그대로다 |
| `lib/launch-queue.ts`, `worker/launch-worker.ts`(PR2) | 대기 항목에 기능의 보드 항목 id(`item`), 기능 단계(`stage`), 분배를 거른 이유(`distributeNote`)를 더하고, 기능 단위로 항목을 빼는 함수를 둔다 |
| `loop/completion-watch.ts`, 끊긴 worker 이어 띄우기, `loop/steps/launch-queue.ts`(PR2) | 그 항목에 끝나지 않은 인계 기록이 있으면 되돌리기와 다시 띄우기를 하지 않는다 |
| `core/machine-config.ts`, `lib/machine-config.ts`(PR2, PR3) | 머신 설정의 `distribute` 절(PR2)과 `machine` 절(PR3). 절 단위로 읽어 한 절의 오류가 다른 절을 막지 않게 한다 |
| `core/config.ts` 의 `SECTIONS`(PR2) | 저장소 설정 `distribute` 절. 모르는 절은 사용법 오류라 먼저 등록한다 |
| `lib/issues.ts`(PR2, 이슈 추적이 소유) | 분배용 진입점 `ensureIssueForDistribution` 하나를 더한다 |
| `lib/memory.ts`, `slot/heavy-slot.ts`(PR3) | Linux 메모리 읽기와 낮은 실행 등급(`nice`) |
| `lib/multi-mac-policy.ts`, `board/board-handoff.ts`(PR3) | 머신 정책 규칙의 `match: "environment"` 판정과, 다시 떴다는 메시지로 저장소 경계 설정의 주소를 바꾸는 일 |
| `lib/workers.ts`(PR3) | `--return` 이 쓰는 worker 멈추기 함수(`stopWorker`). Orca 터미널을 닫고(`lib/orca.ts` 의 `terminal close`) 보드 worker 줄을 끝난 상태로 바꾼다 |
| `loop/lifecycle.ts`, `lib/address-notice.ts`(PR3) | 다시 떴다는 알림. 루프 띄우기가 부르고, 알릴 상대와 송신, 보내지 못한 상대의 기억은 `lib/address-notice.ts` 가 소유한다 |
| `doctor/orch-doctor.ts`(PR3) | 사람 없는 인스턴스 표시(`UNATTENDED`)와 등록되지 않은 장치 이름(`PEER-DEVICE-UNKNOWN`) 알림 |
| `core/relay.ts`(PR4, 새 모듈) | 파일과 네트워크를 쓰지 않는 질문 전달 판단. 메시지 꼴 만들기와 읽기, 질문 기록의 상태 전이, 다시 보내기와 무응답 표시 시각, 같은 질문과 버전을 알아보는 규칙 |
| `core/decision-blocks.ts`(PR4, `worker/worker-ask.ts` 에서 옮김) | 결정 블록 나누기, 형식 검사, 답 줄 대조(`MISSING`). `worker-ask` 와 `orch relay` 가 함께 쓴다 |
| `lib/relay-records.ts`(PR4, 새 모듈) | 질문 기록 `state/relay/<질문 번호>.json` 의 읽기와 쓰기. 잠금은 인계 기록과 같은 `lockFile(repo)` 를 쓴다 |
| `lib/relay.ts`(PR4, 새 모듈) | 질문 보내기, 답 보내기, 닫기, 받은 메시지 처리, 틱마다의 다시 보내기(`relayTick`)와 루프 자리(`relaySyncTick`). 메시지는 `board-handoff.ts` 와 같은 `orchestration send --on` 으로, 카드는 `lib/approvals.ts` 로 보낸다. worker 에게 답을 전할 때는 잠금을 푼 뒤 `orch worker send` 를 프로세스로 부른다 |
| `relay/orch-relay.ts`(PR4, 새 명령), `lib/commands.ts` | `orch relay` 의 `ask`, `answer`, `close`, `show`, `status` 인자와 출력 |
| `board/board-handoff.ts`, `lib/handoff-records.ts`(PR4) | `--sync` 가 질문 전달 제목(`[orch 질문]`, `[orch 답]`, `[orch 받음]`, `[orch 질문 닫힘]`)을 `lib/relay.ts` 로 넘기고, 새 제목 `[orch 가져오기]` 를 처리한다. `--pull` 송신을 더하고, `--return` 은 가져오기 요청을 받은 기능에만 허용한다. 주소를 바꿀 때 그 상대의 끝나지 않은 질문 기록을 다시 보낼 대상으로 표시한다 |
| `core/distribute.ts`, `lib/distribute.ts`(PR4) | 사람 없는 인스턴스의 단계 조건을 지우고, 받은 기록이 있는 기능은 되돌아온 기능이어도 넘기지 않는다. `--sync` 와 주소 변경 알림은 `relaySyncTick` 이 먼저 부르므로 `distributeTick` 에서 뺀다. 장부 다시 만들기는 `relaySyncTick` 으로 옮긴다 |
| `cleanup/steps/state.ts`, `lib/questions.ts`(PR4) | 정기 정리 대상에 `state/relay/` 를 더한다. 질문 전달로 넘긴 worker 질문은 기존 `dismissQuestion` 으로 닫는다(코드 변경 없이 부른다) |

의존 방향은 `loop/steps/distribute.ts` 에서 `lib/distribute.ts`, 그다음 `core/distribute.ts` 와 기존 `board-handoff`, `issues`, `launch-queue`, `multi-mac-policy` 쪽이다. `core/distribute.ts` 는 core 안의 모듈만 부른다.
상대 인스턴스의 상태, worker 수, 보드는 읽지 않는다(스펙 DECISION5). 이 맥이 아는 값은 자기 인계 기록, 넘김 장부와 GitHub 이슈뿐이다.

## 인터페이스와 데이터

### 무거운 검사 원격 실행 넓히기(PR1)

저장소 설정 `remote` 절에 아래 키를 더한다. 원본 표는 [설정 스키마](../../../data-schema.md) "config.json 에 더하는 절" 이다.

| 키 | 값 | 쓰는 곳 |
| --- | --- | --- |
| `remote.jdk` | `21` 같은 JDK 주 버전 문자열 | 원격 준비에서 `${JAVA_HOME:+$JAVA_HOME/bin/}java -version` 의 주 버전과 맞춰 보고, 다르거나 없으면 종료 코드 70. doctor 목록 |
| `remote.browsers` | `["chromium"]` 같은 Playwright 브라우저 이름 목록 | 원격 준비에서 의존성 캐시의 `playwright-core/browsers.json` 이 정한 리비전 폴더(`<이름>-<리비전>`)가 브라우저 캐시에 있는지 본다. 없으면 70. doctor 목록 |
| `remote.deps` | `["web"]` 같은 저장소 루트 기준 폴더 목록 | 원격에서 의존성을 설치할 폴더. lock 파일로 npm 과 pnpm 을 구분한다. 없으면 루트의 `package-lock.json` 만 설치한다. doctor 목록 |

원격 셸 본문에 더하는 준비 단계는 아래와 같다. 기존 node 준비와 같은 자리(명령 시작 표시 앞)에 둔다.

- 워크트리 루트나 하위 폴더에 `gradlew` 가 있으면 Gradle 저장소로 본다. 루트에 있으면 하위 폴더의 `gradlew` 는 보지 않는다. 빌드 설정 파일(모든 `*.gradle`, `*.gradle.kts`, `gradle.properties` 와 `gradlew` 옆의 `gradle/libs.versions.toml`, `gradle/wrapper/gradle-wrapper.properties`)의 경로와 내용으로 sha256 을 맥에서 만든다.
- 원격은 `GRADLE_USER_HOME=~/.cache/orch-remote/gradle/<해시>` 를 쓴다. 래퍼 배포판과 의존성이 여기 남는다. 동시 실행은 Gradle 의 캐시 잠금에 맡긴다. 원격 계정의 `~/.gradle/gradle.properties` 가 있으면 그 해시 폴더에 링크로 건다. 사설 저장소 자격 증명은 원격 계정이 가진 것만 쓰고 맥에서 보내지 않는다.
- `GRADLE_OPTS` 에 `-Dorg.gradle.daemon=false` 를, `JAVA_TOOL_OPTIONS` 에 `-Djava.io.tmpdir=<검사 TMPDIR>` 를 넣는다. 데몬과 테스트 JVM 의 임시 파일이 원격에 남지 않게 한다. 검사가 끝나거나 연결이 끊기면 검사 프로세스 그룹에 TERM 을 보낸다. 스스로 새 세션으로 옮긴 프로세스는 이 신호를 받지 않는다.
- 준비 단계 맨 앞에서 마지막 사용 표시 파일이 14일 지난 `gradle/<해시>` 폴더를 지운다. 해시별로 남기면 디스크가 계속 늘기 때문이다.
- `build/` 는 보내지 않으므로 원격은 늘 처음부터 빌드한다. 실패한 테스트 보고서(`build/reports`)는 원격과 함께 지워지고 맥은 콘솔 출력만 받는다. 스펙 REQ9 가 정한 범위(출력과 종료 코드)다.

`remote.deps` 의 폴더는 `node_modules` 를 캐시해 링크하지 않고, 실행마다 푼 폴더에 설치한다.
pnpm workspace 의 `node_modules/<패키지>` 는 `../packages/<패키지>` 를 가리키는 상대 링크다. 캐시한 폴더를 링크로 걸면 캐시를 만든 다른 실행의 코드를 검사한다.

- 내려받기 캐시(pnpm store, npm cache)만 `~/.cache/orch-remote/packages/<pnpm|npm>-<lock 파일 sha256>` 에 두고, Gradle 캐시와 같은 사용 표시로 14일 지난 것을 지운다. `remote.deps` 를 쓰는 검사가 돌 때만 지우므로, 그 호스트에서 이 설정을 더 쓰지 않으면 남은 폴더를 직접 지운다.
- lock 이 같고 workspace 의 다른 파일이 달라도 설치는 그 실행의 파일로 하므로 섞이지 않는다. lock 과 맞지 않으면 설치가 실패한다.
- 원격 pnpm 이 `packageManager` 와 다르면 70 이다. pnpm 이 맞는 버전을 스스로 내려받는 기능은 끈다.
- `remote.browsers` 는 이 폴더들의 `playwright-core` 를 `@playwright/test` 의 링크까지 따라가 찾는다.

doctor 의 `REMOTE-READY` 목록은 기존 줄(접속, node, 의존성, 비밀값, 대상 명령) 뒤에 `JDK <버전>(JAVA_HOME 이나 PATH)`, `브라우저 <이름>(Playwright 리비전과 시스템 라이브러리)`, Gradle 저장소면 `Gradle 캐시와 사설 저장소 자격 증명` 줄을 낸다. 접속하지 않고 설정만 읽는다.

### 분배 설정(PR2)

머신 설정(`~/.config/orch/config.json`)에 `distribute` 절을 더한다. 검사는 `core/machine-config.ts` 가 소유하고 원본 표는 [설정 스키마](../../../data-schema.md) "사용자 설정 파일" 이다.

| 키 | 값 | 기본 |
| --- | --- | --- |
| `distribute.instances` | `[{ "id": "<peers[].id>", "max": 2, "unattended": false }]` 순서가 곧 우선순위다. `unattended` 는 PR2 에서 REQ18 의 단계 조건에 썼고 PR4 부터 받기만 하고 쓰지 않는다 | 없음. 이 머신은 넘기지 않고, 분배를 켠 저장소에서 받은 인계 처리만 한다 |
| `distribute.wait_min` | 양의 정수(분) | 10 |

`id` 는 머신 정책 `~/.config/orch/peer-boundary.json` 의 `peers[].id` 다. 정책에 없는 id 는 doctor 가 알리고 후보에서 뺀다.
지금 머신 설정 검사는 절마다 숫자 키만 받고, 로더는 어느 절의 문제든 파일 전체를 실패시킨다. `distribute.instances` 는 객체 목록 검사를 따로 두고, 로더는 절마다 문제를 모아 그 절만 쓰지 않게 바꾼다. `capacity` 를 읽는 쪽은 지금과 같게 돈다.

저장소 설정(`.orch/config.json`)에 `distribute` 절을 더한다.

| 키 | 값 | 기본 |
| --- | --- | --- |
| `distribute.enabled` | 참, 거짓 | 거짓 |
| `distribute.instances` | 인스턴스 id 목록. 적은 순서로 본다 | 없으면 머신 설정 순서 |

후보 인스턴스는 "저장소 설정이 고른 id(없으면 머신 설정 전부)" 가운데 "머신 정책이 이 저장소에 허용한 상대" 이면서 "저장소 경계 설정에 등록한 상대" 인 것이다. 회사 저장소와 허용되지 않은 저장소는 경계 판정이 이미 막으므로, 분배는 같은 판정(`lib/multi-mac-policy.ts`)을 먼저 불러 거절 이유를 그대로 알린다.

### 경계 설정을 상대 여럿으로(PR2)

- 저장소 경계 설정 `<orch 루트>/peer-boundary.json` 을 `{"version": 1, "peers": [{"id", "environment", "coordinator"}]}` 로 넓힌다. 옛 꼴 `peer` 하나는 한 개짜리 목록으로 읽는다. 쓰는 쪽은 새 꼴만 쓴다.
- 머신 정책의 `repos` 는 같은 저장소의 규칙을 여럿 받는다(상대마다 한 줄). 판정은 `--on` 이 가리키는 상대의 규칙을 찾아 지금과 같은 검사를 한다.
- `board-handoff.ts` 의 송신은 `--on` 으로 상대를 고르고, `--sync` 는 보낸 쪽이 등록한 상대 가운데 하나인 메시지를 처리한다. 인계 기록에는 지금처럼 그 상대를 적는다.
- 상대 코디네이터를 무엇으로 알아보는지는 아래 "원격 인스턴스 코디네이터(PR3)" 의 DECISION16 이 정한다.

### 루프가 보내는 교차 인스턴스 메시지(PR2, PR3)

루프는 코디네이터 Claude 세션 안에서 `orch loop start` 로 시작한 프로세스라 그 세션의 `CLAUDECODE` 와 `ORCA_TERMINAL_HANDLE` 을 물려받는다. 경계 래퍼는 이 값으로 검증한 에이전트인지 보고, 받는 쪽은 보낸 터미널로 상대를 확인한다.
`lib/orca.ts` 를 불러온 orch 프로세스가 부르는 `orca` 는 래퍼 프로세스를 띄우지 않고 부른 프로세스 안에서 래퍼와 같은 판정(`lib/multi-mac/orca-direct.ts`)을 거친다. 이 문서의 "경계 래퍼" 는 두 경로를 함께 가리킨다.
분배와 되돌림, 다시 떴다는 알림은 이 경로로만 보낸다. 원격 인스턴스도 Orca 가 띄운 Claude 코디네이터 세션 안에서 루프를 시작하며, 셸 서비스가 루프를 직접 띄우지 않는다.
경계 규칙 1(검증한 에이전트만)의 뜻은 "검증한 에이전트 세션과 그 세션이 띄운 orch 프로세스" 로 지금과 같다. 그 값이 없는 루프의 교차 송신은 래퍼가 거부하고, 루프는 이유를 주 Run 에 알린다.

### 대기 목록과 분배 판단(PR2)

`launch-worker.ts` 가 대기 항목을 등록할 때 보드 항목과 기능 단계를 함께 적는다.

- `item` 은 보드 등록(`registerBoard`)과 같은 찾기(`core/board-find.ts`)의 결과다. 지시서에 `보드 항목 id:` 가 없어도 찾은 항목을 쓴다. 찾지 못하면 분배하지 않는다(이유 `no-item`).
- 이어 띄우기(`resume-worker.ts`)도 `item` 을 적는다. 그 dispatch 의 worker 줄이 한 항목에만 있으면 그 항목이고, 어느 항목에도 없으면 지시서의 항목 id 다. 둘 이상에 있으면 적지 않는다. 이어 띄우기는 `item` 이 있어도 넘기지 않는다(이유 `not-new`).
- `item` 이 없는 요청은 그 기능을 넘겨도 대기 목록에서 지우지 못한다. 그래서 루프가 다시 부른 띄우기와 이어 띄우기는 시작 직전에 자기 브랜치로 보낸 인계 기록을 찾는다(`replayHandedOver`). 끝나지 않은 인계가 있거나, 요청을 등록한 뒤에 넘긴 기능이면 시작하지 않고 `LAUNCH-WAIT-FAILED` 로 알린 뒤 뺀다. 되돌아온 기능은 막지 않는다. 브랜치 없이 넘긴 기능(기록의 `branch` 와 `verificationTargets` 가 모두 비었다)은 비교할 값이 없어 이 확인으로 막지 못한다.
- `stage` 는 줄 형식과 frontmatter 를 함께 읽는 기존 파서(`core/feature-stages.ts`)로 읽은 첫 미완료 단계다. 없어도 되고, 인계 요약의 "다음 단계" 에만 쓴다. PR2 에서는 사람 없는 인스턴스로 보낼지 정하는 데도 썼으나 PR4 에서 그 조건이 빠졌다.

루프 단계는 분배를 켠 저장소에서 틱마다 아래를 한다.

1. `orch board handoff --sync --run <주 Run>` 을 부른다. 받은 인계, 회신, 원본 정리가 여기서 이어진다. 받은 기능이 생기면 주 Run 에 알린다. 상대 등록이나 머신 정책을 고치면 풀리는 보류는 `HANDOFF-SKIP` 으로 메시지마다 한 번 알린다. 다시 봐도 결과가 같아 끝낸 메시지(형식 오류, 기록 없음 등)와 인계보다 먼저 처리돼 다음 틱을 기다리는 가져오기 요청은 루프 로그에만 남긴다.
2. 대기 목록에서 결과(`outcome`)도 선점(`claimedAt`)도 없는 항목을 `item` 으로 묶고, 묶음의 가장 이른 `registeredAt` 이 `wait_min` 을 넘긴 기능을 등록 순서로 본다. 한 틱에 한 기능만 넘긴다.
3. `core/distribute.ts` 의 `eligibility` 가 넘길 수 있는지 정한다. 모두 `launch` 요청이고(명령이 `launch` 가 아니거나 `reuseTerminal`, `replaceTerminal`, `resumeDispatch` 칸이나 `--terminal`, `--resume-remote`, `--retry-of`, `--task` 인자가 있으면 `not-new`), 그 기능에 끝나지 않은 인계가 없고(`handoff`), 그 기능에 이 맥에서 일하는 worker 가 없고(`working`), 기능 워크트리가 깨끗해야 한다(`dirty`). 그 이슈에 받은 기록이 있으면 끝났는지와 관계없이 `received` 다(스펙 DECISION27). 받은 기록은 회신을 보내면 끝난 것으로 보므로 끝나지 않은 기록만 보면 받은 기능이 곧 다시 넘어간다. 이 맥이 넘겼다가 되돌아온 기능(받은 기록에 `returned: true`)도 같다. PR4 부터 되돌아오는 일은 사용자가 가져온 때뿐이라 다시 넘기지 않는다(스펙 DECISION27). PR2 의 "되돌아온 뒤 등록한 띄우기는 다시 넘긴다" 예외는 PR4 에서 지운다. 이슈의 지금 맡은 쪽이 다른 인스턴스면 `not-ours` 다.
4. 대기 항목의 지시서 경로를 읽는다. 비공개 낱말이 있으면 장부에 적기 전에 `private-words` 로 알리고 넘기지 않는다. `cloud: only` 지시서(`cloudOnly`)의 본문을 보낼 수 없으면 `only-spec` 을 적고 넘기지 않는다. 받는 쪽은 본문으로만 그 표시를 알기 때문이다. 대기열 단계가 `LAUNCH-WAIT-SPEC` 으로 이미 알렸으면 다시 알리지 않는다. 이어서 머신 공용 잠금(`<머신 폴더>/distribute/lock`) 안에서 넘김 장부를 읽고, `pickInstance` 가 후보를 순서대로 보며 상한(`max`)이 남은 첫 인스턴스를 고른다. 없으면 `full` 이다. 사람 없는 인스턴스도 같은 규칙으로 고른다(PR4, REQ18). PR2 와 PR3 에 있던 단계 조건과 `needs-decision` 이유는 PR4 에서 지운다.
5. 넘기지 못하면 이유를 대기 항목의 `distributeNote` 에 적고, 이유가 바뀌었을 때만 주 Run 에 한 번 알린다.
6. 고르면 장부에 그 기능을 먼저 적고 잠금을 푼다. 이슈가 없으면 `ensureIssueForDistribution` 으로 만들고 맡는다. 이어서 인계를 보낸다. 인계 기록이 남으면 그 기능의 대기 항목을 한 번에 지우고 "어느 기능을 어느 인스턴스로" 를 주 Run 에 알린다. 인계 기록이 남기 전에 실패하면 장부에서 지우고 대기 항목을 둔다.

PR2 의 "REQ18 의 단계 조건"(기준 브랜치의 스펙 확인과 기술 설계, 또는 `loop: {none: ...}` 지시서)은 PR4 에서 지운다. 스펙이 단계와 관계없이 넘기라고 바꿨기 때문이다(스펙 DECISION35).

인계 요약은 루프가 새 글을 쓰지 않는다. `자동 인계: 이 맥 대기 <N>분. 다음 단계 <stage 또는 미정>.` 꼴의 고정 문장 뒤에 기능 스펙 `## 목표` 절의 앞 두 문장을 붙이고 500자에서 자른다. 붙인 글이 기존 `summaryProblem` 에 걸리면(백틱, 경로, 비공개 낱말) 고정 문장만 보낸다. 자동 인계는 읽을 수 있는 지시서 본문을 메시지 헤더 `specs` 에 base64url 로 인코딩한 JSON 문자열 배열로 넣는다. 요약 뒤에 붙이지 않는다. 지시서에는 `---` 가 있어 요약 구분자와 겹치기 때문이다. 칸이 없으면 옛 메시지와 같다. 받는 쪽 `--sync` 는 칸이 있으면 `.orch/specs/spec-handoff-<번호>.md` 에 저장한다. 본문이 여럿이면 `spec-handoff-<번호>-1.md` 부터 번호를 붙인다. 프론트매터의 `board.id` 나 `board.new` 는 받은 보드 항목 id 로 바꾸고, `common` 이 절대 경로나 홈 경로면 받는 쪽 `.orch/specs/spec-common.md` 절대 경로로 바꾼다. `loop.spec` 과 `paths` 의 절대 경로나 홈 경로가 받는 저장소 안의 파일을 가리키면 그 저장소의 상대 경로로 바꾼다. `board.pr_row` 가 있으면 기준 브랜치 설계의 PR 나눔 표로 받는 항목의 PR 줄을 만든다. 표에 그 번호가 없으면 지시서에서 뺀다. 보내는 쪽 PR 줄의 번호와 PR 번호와 머지 여부는 메시지 헤더 `pr_rows` 로만 보내고, 받는 쪽은 만든 줄에 그 PR을 건다. 머지된 줄은 머지로 적고, 저장소 경로와 GitHub 이슈 본문에는 넣지 않는다. 지시서의 첫 단계가 technical-design 도 implementation 1 도 아니면 받은 항목에 그 기능 단계 줄을 만든다. PR 줄이 표에 없어 지시서에서 뺀 경우도 같다. 나머지 본문은 그대로 둔다. 코디네이터는 `orch worker launch --spec` 로 그 파일을 띄운다. GitHub 이슈 본문에는 지시서를 넣지 않고 지금처럼 제목과 목표만 둔다. 칸이 없으면 받는 쪽은 이슈와 기준 브랜치의 스펙을 읽어 자기 지시서를 쓴다. 읽을 수 있는 지시서에 비공개 낱말이 있으면 이슈를 만들기 전에 넘기지 않고 `private-words` 로 알린다. 알림에는 낱말 값을 넣지 않는다.

### 넘김 장부(PR2)

머신 폴더 `distribute/ledger.json` 은 이 맥이 넘겨 두고 끝나지 않은 기능의 목록이다. 저장소 여럿이 같은 상대를 고르므로 상한은 저장소별 인계 기록이 아니라 이 장부로 센다(스펙 DECISION4).

- 줄: `{ instance, repo, item, issue?, handoff?, recordedAt, endedAt?, endReason? }`. 쓰기는 `distribute/lock` 안에서 다시 읽고 고친 뒤 원자적으로 바꾼다. 소유는 `lib/handoff-ledger.ts` 다.
- 열쇠는 `repo` 와 `item` 이다. 자동 넘김은 고를 때 이슈와 인계 번호 없이 줄을 먼저 쓴다(예약). 이슈를 만들면 같은 잠금 안에서 그 줄에 이슈 주소를 채우고, 송신 함수는 같은 열쇠의 끝나지 않은 줄이 있으면 인계 번호만 채운다. 없을 때만 새 줄을 쓴다. 그래서 한 넘김이 두 줄이 되지 않는다.
- 인계 번호가 없는 예약은 이슈 닫힘이나 되돌아옴으로 끝낼 수 없다. 그래서 인계 기록이 남기 전에 실패하면 예약을 바로 지우고, 루프가 중간에 죽어 남은 예약은 다음 끝내기 조회가 `recordedAt` 에서 10분이 지났고 같은 항목의 인계 기록이 없으면 지운다.
- 사람이 `orch board handoff` 로 직접 넘긴 인계도 송신 함수가 같은 장부에 적는다(스펙 DECISION25). PR2 전에 만든 끝나지 않은 보낸 기록은 분배를 켠 저장소의 루프가 장부를 다시 만들 때 함께 옮긴다. 옮기는 명령은 따로 두지 않는다.
- 끝내기는 분배 여부와 관계없이 돈다. 장부에 줄이 있는 맥의 상주 루프는 어느 저장소의 루프든 틱마다 머신 공용 잠금을 한 번 잡고, 장부 전체의 끝나지 않은 줄의 이슈 상태를 묶어 조회한다(`gh` 공유 캐시, 저장소당 한 번). 닫혔으면 `issue-closed` 로 적는다. 같은 이슈의 `returned` 받은 기록이 그 줄의 `recordedAt` 뒤에 만들어졌으면(`--sync` 가 적는다) `returned` 로 적는다. 앞 회차에서 되돌아온 기록은 다시 넘긴 새 줄을 끝내지 않는다. 다른 저장소의 루프가 먼저 했으면 그 틱은 건너뛴다. 인계 기록으로 보는 판단(되돌아옴, 기록 사라짐, 오래된 예약 지우기)은 그 줄의 저장소 루프만 한다. 저장소마다 orch 폴더가 다를 수 있어 다른 저장소의 루프는 그 기록을 찾지 못할 수 있기 때문이다. 이슈 닫힘은 어느 저장소의 루프든 본다.
- 머신 폴더는 잃어도 되는 값을 두는 곳이다. 장부가 사라지면 각 저장소 루프가 끝나지 않은 보낸 기록(상태와 관계없이 `endedAt` 판단 전)으로 줄을 다시 만들고, 다음 끝내기 조회가 이슈 상태로 끝난 줄을 다시 적는다.

`orch distribute status` 는 인스턴스마다 `DISTRIBUTE <id> <끝나지 않은 수>/<상한>` 줄(머신 설정에 없는 인스턴스의 상한은 `?`)과 그 아래 기능 줄(저장소, 항목, 이슈, 보낸 시각, 회신 여부)을 낸다. 인스턴스가 없으면 `DISTRIBUTE-NONE`, 머신 설정이 틀렸으면 `DISTRIBUTE-CONFIG` 줄을 낸다. `orch status` 의 `DISTRIBUTE` 줄은 같은 장부에서 인스턴스마다의 수를 한 줄로 낸다.

### 브랜치 없는 인계(PR2)

기능 브랜치가 GitHub 에 없고 그 이름의 로컬 브랜치와 워크트리도 없으면 브랜치 없는 인계다. 메시지의 `branch:` 와 `commit:` 줄을 `-` 로 보낸다.
받는 쪽은 `-` 이면 원격 브랜치 확인을 건너뛰고 항목만 올린다. 로컬에만 있고 push 하지 않은 브랜치는 지금처럼 거절하며, 분배 이유는 `unpushed` 다.

### 다시 보내기와 기록 잠금(PR2)

보낸 인계 기록(`state/handoffs/<번호>.json`, role `send`)에 칸을 더한다. 원본 꼴은 `lib/handoff-records.ts` 머리 주석이 소유한다.

| 칸 | 뜻 |
| --- | --- |
| `recordedAt` | 기록을 처음 만든 시각. 없는 옛 기록은 `updatedAt` 으로 읽는다 |
| `retriedAt`, `noticedAt` | 다시 보낸 시각, 무응답을 알린 시각 |
| `auto` | 루프가 넘겼는지 |

루프는 `auto` 인 기록에만 다시 보내기를 한다. 사람이 직접 보낸 인계는 두 맥 스펙 DECISION8 대로 사람이 다시 시도한다.
회신(송신 상태 `done`)이 없을 때 `recordedAt` 에서 30분이 지나면 같은 번호와 본문으로 한 번 다시 보낸다. 상태가 `recorded`(넘김 댓글이나 전송 전에 멈춘 것)여도 같은 재시도 경로로 이어 간다. `retriedAt` 에서 30분이 지나면 주 Run 에 한 번 알린다. 자동 해제는 하지 않는다.
인계 기록을 바꾸는 쪽(송신, `--sync`, 루프의 시각 칸)은 모두 저장소 인계 잠금(`lockFile(repo)`) 안에서 다시 읽고 고친다.

### 받는 쪽 이슈 닫기(PR2)

넘긴 기능은 받는 쪽에서 이슈가 닫혀야 장부에서 빠진다. 받는 쪽 `--sync` 가 맡음 댓글을 단 뒤 이슈 추적의 이슈 기록에 그 이슈를 연결 상태(`linked`)로 적는다. 그러면 받는 쪽 보드 항목이 끝날 때 이슈 추적의 닫기 규칙이 그대로 이슈를 닫는다.

### 이슈 자동 만들기(PR2)

`lib/issues.ts` 의 `ensureIssueForDistribution(repo, itemId)` 를 부른다. 이슈 추적의 `ensureIssue` 와 만들기 조건을 비교하면 다음과 같다.

| 검사 | 이슈 추적 `ensureIssue` | 분배 진입점 |
| --- | --- | --- |
| `issues.enabled` | 켠 저장소만 | 보지 않는다. 분배를 켠 저장소다 |
| 켜기 전 항목(`baseline`) 제외 | 뺀다 | 보지 않는다 |
| 제목 | 스펙 제목 | 보드 항목 제목(스펙 REQ6) |
| 본문 | 목표 절 앞 두 문장과 기준 브랜치 스펙 링크. 둘 중 하나라도 없으면 만들지 않는다 | 스펙과 목표 절이 있으면 같은 본문, 없으면 제목만 |
| 공개 저장소이거나 소유자 저장소 | 본다 | 같다 |
| 비공개 낱말 목록이 없으면 만들지 않음, 걸리면 위치만 알림 | 그렇다 | 같다 |
| 맡음 댓글, 보드 `issue` 칸, 이슈 기록 | 쓴다 | 같다 |

### 인계 준비 표시(PR2)

사람이 기능을 다른 인스턴스로 옮길 때는 일하는 worker 를 먼저 끝내야 한다(인계는 일하는 worker 가 있으면 거절한다). 그런데 worker 가 push 하고 완료 보고를 보내면 상주 루프(`loop/completion-watch.ts` 의 되돌리기)가 "PR 을 열기 전에 완료 보고가 왔다" 로 보고 같은 워크트리에 다시 띄운다. 2026-12-07 다른 저장소에서 다섯 번 관찰했다. 사용자가 이 문제를 PR2 범위에 넣었다(2026-12-07).

- 새 동작 `orch board handoff <항목> --on <환경> --prepare` 가 인계 기록을 새 송신 상태 `preparing` 으로 만든다. 이슈 댓글과 메시지는 보내지 않고, 보드 handoff 칸에 인계 번호를 적는다.
- 코디네이터는 표시를 단 뒤 worker 에게 커밋과 push, 완료 보고를 지시하거나 `stopWorker` 로 닫는다. 이어서 `--summary` 를 붙인 같은 명령이 `preparing` 기록을 이어 받아 지금의 송신 순서(기록, 넘김 댓글, 전송)로 간다.
- 되돌리기와 다시 띄우기는 그 항목에 끝나지 않은 인계 기록(`preparing` 포함)이 있으면 하지 않는다. 대상은 완료 보고 뒤 되돌리기(`completion-watch.ts`), 끊긴 worker 이어 띄우기, 대기 목록 재시도다. 띄우기(`launch-worker.ts`)는 이미 `activeHandoff` 로 막는다. 되돌리지 않았을 때는 "인계 준비 중이라 되돌리지 않았다" 를 주 Run 에 한 번 알린다.
- `--prepare --cancel` 은 `preparing` 상태의 기록만 지워 표시를 거둔다. 전송한 뒤의 기록은 지금처럼 자동으로 풀지 않는다.
- 자동 분배는 일하는 worker 가 없는 기능만 넘기므로 이 표시를 거치지 않는다. 장부와 상한도 `preparing` 을 세지 않는다. 아직 다른 인스턴스로 보내지 않았기 때문이다.

### 원격 인스턴스 코디네이터(PR3)

머신 설정에 `machine` 절을 더한다. `machine.unattended`(참, 거짓, 기본 거짓)는 원격 인스턴스에서만 참으로 둔다.

- 참이면 `capacity.worker_max` 의 기본값이 3 이다. 설정에 값이 있으면 그 값을 쓴다.
- 참이면 코디네이터는 `orch relay --help` 의 안내를 따른다. PR3 에서는 사용자 결정 질문을 받는 즉시 `--return` 을 부르게 했다. PR4 부터는 "질문 전달(PR4)" 절대로 맥에 질문을 전하고 기다린다.
- 참이면 비공개 낱말 목록(`~/.config/orch/private-words.txt`)이 없을 때 `--return` 의 push, 인계 요약, 이슈 만들기, 질문 전달(PR4)을 모두 하지 않는다.
- 참이면 밤사이 기록(폴더 역할 기능의 `orch night`)을 쓰지 않는다(PR4, DECISION29).

`orch board handoff <항목> --return [--question <질문 요지>]` 은 아래 순서다. 받은 인계 기록이 없으면 거절한다.
PR4 부터 이 순서는 맥의 가져오기 요청(REQ24)을 받았을 때만 돈다. `--sync` 가 가져오기 요청을 받으면 이 순서를 부르고, 코디네이터가 직접 부르는 `--return` 은 그 항목에 처리하지 못한 가져오기 요청이 있을 때만 허용한다(실패 뒤 이어 가기). `--question` 은 지우고, 요약의 고정 문장은 `사용자 요청으로 맥으로 가져온다.` 로 바꾼다.

1. 인계 준비 표시(`preparing`)를 먼저 남긴 뒤 그 항목의 worker 를 `stopWorker` 로 멈추고 보드 worker 줄을 끝난 상태로 바꾼다. 송신은 일하는 worker 가 있으면 거절하므로 이 순서를 지킨다. 준비 표시는 멈춘 worker 를 상주 루프가 되살리지 않게 하고, 뒤 단계가 실패해도 남는다. 살아 있는 dispatch 에 닫을 터미널이 아직 없으면(대기 상태) 멈춘 것으로 보지 않고 거절한다.
2. 워크트리에 변경이 있으면 `wip: <항목> 원래 맥으로 되돌림` 커밋을 만든다. 커밋 메시지, 파일 이름, 바뀐 줄을 비공개 낱말 검사(`lib/private-words.ts`)에 넣고 걸리면 push 하지 않고 원래 맥에 걸렸다는 사실만 보낸다. 검사는 이 명령이 했고 진행 중 변경은 저장소의 커밋 훅을 통과하지 못할 수 있어 훅 없이(`--no-verify`) 커밋한다. worker 가 이미 커밋해 두고 push 하지 않은 커밋도 같은 검사에 넣는다. 이번 push 로 공개될 커밋 전부의 메시지, 파일 이름, 더한 줄이 대상이다. 항목의 worker 줄에 대표 브랜치와 다른 브랜치가 있으면 그 브랜치도 같은 방법으로 커밋해 push 하고, 요약 끝에 `함께 push 한 브랜치: …` 를 붙인다. 인계 메시지는 대표 브랜치 하나만 전하기 때문이다.
3. push 한 뒤 받은 인계 기록의 상대(원래 맥)로 기존 송신 함수를 부른다. 요약은 고정 문장이다. PR3 에서는 `사용자 결정이 필요해 되돌린다.` 뒤에 `--question` 의 질문 요지를 붙였고, PR4 부터는 `사용자 요청으로 맥으로 가져온다.` 만 보낸다.

실패를 알리는 메시지는 제목 `[orch 되돌림 실패] <받은 인계 번호>` 이고 본문에는 이유 낱말(낱말 목록 없음, 검사에 걸림, 커밋 실패, push 실패, 독립 검증 기록을 보낼 수 없음) 하나만 적는다. 걸린 글과 파일 이름은 보내지 않는다. 원래 맥의 `--sync` 가 `HANDOFF-RETURN-FAILED` 줄로 주 Run 에 알린다. 사람 없는 인스턴스에 낱말 목록이 없으면 worker 를 멈추기 전에 이 메시지만 보내고 끝낸다.
4. 받는 원래 맥의 `--sync` 는 보낸 기록이 있는 이슈의 인계를 받으면 받은 기록에 `returned: true` 를 적고, 넘김 장부의 그 줄을 `returned` 로 끝낸다.

상대를 알아보는 방법은 DECISION16 이다. 머신 정책의 저장소 규칙에 `coordinators` 대신 `match: "environment"` 를 둘 수 있게 한다. 원격 인스턴스 쪽 정책도 맥을 같은 방식으로 적는다. 맥 코디네이터도 `--resume` 같은 일로 터미널이 바뀌는데 원격 인스턴스에는 고칠 사람이 없기 때문이다.

- 이 규칙의 상대에게 보낼 때 경계 판정은 `--to` 가 저장소 경계 설정에 지금 적힌 그 상대의 코디네이터 주소인지만 본다. 머신 정책의 주소 목록과는 대조하지 않는다. 송신 명령 종류, 세션의 저장소, 회사 저장소 차단, 비공개 낱말 검사는 그대로다.
- 받을 때 `--sync` 는 보낸 쪽 장치가 그 상대이면 터미널과 관계없이 처리한다. Orca 는 다른 장치의 메시지 보낸 쪽을 `<터미널> on <장치 이름>` 으로 적고, 장치 이름은 환경 이름과 같다는 근거가 없다. 그래서 머신 정책의 상대에 `devices`(장치 이름 목록) 칸을 더하고 `match: "environment"` 규칙은 이 칸을 요구한다. 값은 페어링 뒤 테스트 메시지의 보낸 쪽에서 확인해 적고, doctor 가 받은편지함에서 본 등록되지 않은 장치 이름을 알린다. 보낸 세션이 허용 저장소의 Claude 세션인지는 보낸 쪽 경계 훅이 지킨다.
- 주소가 바뀌었다는 메시지(`[orch 주소 변경]`)에는 새 코디네이터 터미널을 적는다. 다시 떴다는 알림이 이 메시지다. 진행 중인 기능이 걸린 쪽은 사람 없는 인스턴스든 맥이든 자기 코디네이터 터미널이 바뀌면 그 상대들에게 보낸다(아래 알릴 상대). `--sync` 는 인계 제목과 함께 이 제목도 처리해, `match: "environment"` 상대의 장치에서 왔으면 저장소 경계 설정의 그 상대 `coordinator` 를 새 값으로 바꾸고 주 Run 에 알린다. 머신 정책은 바꾸지 않는다.
- 걸린 기능 없이 다시 뜬 쪽은 주소 변경을 보내지 않는다. 그래서 `--sync` 는 `match: "environment"` 상대의 장치에서 온 인계 요청과 회신도 보낸 터미널이 설정의 주소와 다르면 같은 방법으로 주소를 바꾼다. 그 상대가 보낸 가장 나중 메시지일 때만 바꿔, 다음 동기화로 미뤄 둔 옛 요청이 새 주소를 되돌리지 않게 한다. 다시 뜬 쪽이 먼저 보내는 인계의 회신이 새 터미널로 간다. 다시 뜬 쪽이 받기만 하는 경우(걸린 기능 없이 다시 뜬 원격 인스턴스에 맥이 처음 넘길 때)는 맥이 옛 주소로 보내므로 기존 무응답 규칙으로 사람이 알아챈다.
- `match: "environment"` 상대의 인계 기록은 회신과 원본 정리를 판정할 때 기록에 적힌 코디네이터 주소가 아니라 상대 id 와 장치로 대조한다(지금 `finishSend` 는 기록의 주소와 현재 설정의 주소가 다르면 회신을 거절한다). 주소 변경을 처리할 때 그 상대의 끝나지 않은 인계 기록의 `peer.coordinator` 도 같은 잠금 안에서 새 값으로 바꿔, 다시 보내기가 새 주소로 간다.
- 보낸 쪽 표시는 같은 장치의 로컬 송신으로 흉내 낼 수 있다. 위조한 주소 변경은 보낼 곳을 엉뚱한 터미널로 바꿀 수 있지만 상대 환경과 경계 판정은 그대로다. 바뀐 주소로 보낸 인계는 회신을 받을 때까지 기존 무응답 규칙(30분 다시 보내기와 알림)으로 다루고, 주소가 바뀔 때마다 주 Run 에 알려 사람이 알아챌 수 있게 한다.
- `coordinators` 를 적은 기존 규칙은 지금처럼 터미널 주소로 대조한다.

주소 변경 알림은 `loop/lifecycle.ts` 가 보낸다. 알릴 상대는 진행 중인 기능이 걸린 상대다. 받은 쪽은 받은 기록 가운데 이슈가 열려 있고 되돌려 보내지 않은 기능의 보낸 쪽이고(받은 기록은 회신 직후 끝난 것으로 보므로 기록 상태로는 정하지 않는다), 보낸 쪽은 장부의 끝나지 않은 줄의 인스턴스다. 이슈 상태는 장부 끝내기와 같은 묶음 조회를 쓴다. 루프가 시작할 때와 주 Run 의 코디네이터 터미널이 바뀐 것을 볼 때(`restartForHandle` 과 같은 자리), 이 상대마다 `[orch 주소 변경]` 메시지를 `send --on` 으로 보낸다. 원격 인스턴스에서는 이것이 스펙 REQ16 의 다시 떴다는 알림이다. 상대마다 마지막으로 알린 코디네이터 터미널을 `state/address-notice.json` 에 적어 같은 값으로는 다시 보내지 않는다. 분배 단계가 틱마다 상대를 다시 정해, 지금 터미널을 아직 알리지 않은 상대에게만 보낸다. 그래서 보내지 못한 상대에게는 다음 틱에 다시 보내고, 다시 뜰 때 걸린 기능이 없던 상대에게도 뒤에 기능이 생기면 그때 알린다. 이미 알린 상대의 기록과 닫힌 것을 본 이슈는 조회하지 않는다. 상대를 정하는 일과 송신은 `lib/address-notice.ts` 가 맡고 `loop/lifecycle.ts` 의 루프 띄우기가 부른다.

Linux 에서는 `lib/memory.ts` 가 `/proc/meminfo` 의 `MemAvailable / MemTotal` 을 free 비율로 쓴다. 자기 cgroup 부터 루트까지 올라가며 `memory.max` 가 숫자인 그룹마다 `(max - 쓴 양) / max` 를 구하고(쓴 양은 `memory.current` 에서 `memory.stat` 의 `inactive_file` 을 뺀 값이다. 비울 수 있는 파일 캐시를 쓴 양으로 세면 빌드 한 번 뒤 여유가 늘 모자라게 보인다), 이 값들과 장비 비율 가운데 가장 작은 값을 쓴다. 부모 그룹을 다른 프로세스와 함께 쓰면 자기 그룹보다 부모의 여유가 작을 수 있기 때문이다. CPU 여유는 지금처럼 `os.cpus()` 라 장비 전체로 잰다. 검사 실행 등급은 macOS 의 `taskpolicy` 대신 `nice -n 10` 을 붙인다. 메모리 대기(`slot/mem-gate.ts`)도 같은 함수로 현재 플랫폼의 값을 읽는다.

### 질문 전달(PR4)

사람 없는 원격 인스턴스의 사용자 결정 질문과 확인 요청을 그 기능을 넘긴 맥으로 보내고 답을 돌려받는다. 기능과 worker 는 원격 인스턴스에 그대로 있다.
오가는 길은 두 맥 인계와 같은 Orca 메시지 하나다(스펙 DECISION37). 새 경계 호출, 이슈 댓글, 상대 세션 읽기를 쓰지 않는다.
양쪽 모두 같은 코드(`lib/relay.ts`)를 쓰고, 어느 쪽 역할인지는 질문 기록의 `role` 이 정한다. 원격 쪽은 `ask`, 맥 쪽은 `relay` 다.

#### 메시지

제목 뒤에는 질문 번호(가져오기는 인계 번호)가 오고, 본문 첫 줄은 `orch-relay v1`, 이어서 `키: 값` 줄, `---` 뒤에 본문이다. 꼴은 `core/relay.ts` 가 소유한다.

| 제목 | 방향 | 머리 칸 | `---` 뒤 |
| --- | --- | --- | --- |
| `[orch 질문]` | 원격에서 맥 | `id`, `rev`(버전, 1부터), `handoff`(받은 인계 번호), `issue`, `from`, `to`, `kind`(`decision`, `confirm`, `notice`), `hash`(본문 sha256 앞 12자) | 결정 블록, 확인 요청 본문, 또는 고정 알림 문장 |
| `[orch 답]` | 맥에서 원격 | `id`, `rev`(답한 질문의 버전), `from`, `to`, `type`(`answer`, `followup`), `hash` | 답 줄(`D1=…`), 확인 답, 또는 되물음 |
| `[orch 받음]` | 받은 쪽에서 보낸 쪽 | `id`, `rev`, `from`, `to`, `of`(`question`, `answer`, `closed`), `result`(`open`, `applied`, `already-closed`, `stale`) | 없음 |
| `[orch 질문 닫힘]` | 원격에서 맥 | `id`, `from`, `to`, `by`(`session`, `worker`, `pull`) | 없음 |
| `[orch 가져오기]` | 맥에서 원격 | `id`(인계 번호), `from`, `to` | 없음 |

- 질문 번호는 `<받은 인계 번호>-q<순번>` 이다. 순번은 원격 쪽이 저장소 인계 잠금 안에서 그 인계의 질문 기록 가운데 가장 큰 순번에 1 을 더해 정한다. 기록은 그 기능이 끝날 때까지 지우지 않으므로 번호가 다시 쓰이지 않는다.
- 받는 쪽의 중복 판정은 번호, 버전, 해시가 모두 같을 때다. 그때는 처리하지 않고 지난번과 같은 받음을 다시 보낸다(REQ20). 같은 번호에서 지금보다 낮은 버전이 오면 처리하지 않고 `stale` 로 받음을 보낸다.
- 받는 쪽은 보낸 쪽 장치와 인계 기록으로 상대를 확인한다. 맥은 `handoff` 칸의 번호가 그 상대로 보낸 인계 기록(role `send`)이어야 받고, 원격은 그 질문의 기록이 있고 기록의 상대가 보낸 쪽이어야 받는다. 대조는 `--sync` 의 기존 상대 확인(`peerOfSender`)을 그대로 쓴다.
- 보낼 때의 주소는 늘 그때의 저장소 경계 설정(`env.peers`)에서 상대 id 로 읽는다. 기록의 `peer` 는 상대 id 를 찾는 데만 쓴다. 경계 래퍼는 지금 설정에 적힌 주소만 통과시키므로, 주소가 바뀐 뒤 옛 주소로 보내는 일이 없게 한다.
- 보내기 전 본문 검사는 `summaryProblem` 이 아니라 비공개 낱말 검사(`lib/private-words.ts`)만 한다. 결정 블록에는 백틱과 경로가 들어갈 수 있어서다. 경계 래퍼의 검사는 그대로 다시 돈다.

#### 질문 기록

`<orch 루트>/state/relay/<질문 번호>.json` 이다. 인계 기록과 같은 저장소 인계 잠금(`lockFile(repo)`) 안에서 다시 읽고 고친다. `--sync` 가 이미 이 잠금을 잡고 돌기 때문이다.

| 칸 | 뜻 |
| --- | --- |
| `id`, `role`, `handoff`, `issue`, `item`, `peer` | 질문 번호, `ask`(원격) 또는 `relay`(맥), 인계 번호, 이슈, 보드 항목(원격만), 상대 id |
| `kind`, `rev`, `body`, `hash` | 질문 종류, 지금 버전, 지금 버전의 본문과 해시 |
| `worker` | 질문한 worker 의 `dispatch` 와 질문 메시지 id. 코디네이터가 스스로 묻는 질문(머지 보류, 범위 변경)은 없다 |
| `state` | `open`, `answered`, `closed`. `open` 에서 다른 둘로 한 번만 바뀐다 |
| `answer`, `answerHash`, `answeredBy` | 적용한 답, 그 해시, `mac`, `session`, `worker`, `pull` 가운데 하나 |
| `sentAt`, `retriedAt`, `ackedAt`, `unreachableAt` | 원격 쪽 질문의 송신, 다시 보냄, 받음 회신, 무응답 표시 시각. 맥 쪽 답과 원격 쪽 닫힘 알림에도 같은 네 칸을 `answer`, `closed` 접두로 둔다 |
| `resendDue` | 주소 변경으로 다시 보낼 차례. 다음 `relayTick` 이 보내고 지운다 |
| `card`, `run` | 맥 쪽 승인 카드 id 와 카드를 올린 주 Run |
| `stepMark` | 원격 쪽이 바꾼 보드 단계의 번호와 바꾸기 전 상태. 그 항목의 첫 열린 질문만 적는다 |
| `deliveredAt` | 원격 쪽에서 답을 worker 에게 전한 시각 |

- 기록은 원격 쪽에서는 그 보드 항목이 끝나거나 가져오기로 넘어간 뒤, 맥 쪽에서는 넘김 장부의 그 줄이 끝난 뒤 정기 정리가 상태 파일 기한(`state_days`)으로 옮긴다. 그 전에는 지우지 않는다. `cleanup/steps/state.ts` 의 대상에 `state/relay/` 를 더한다.
- 원격 보드의 결정 필요 표시와 맞추려고, `relay ask` 가 worker 질문을 전하면 그 질문 메시지를 기존 닫은 질문 기록(`lib/questions.ts` 의 `dismissQuestion`, 이유 `relayed <질문 번호>`)에 적는다. 그래서 원격 보드와 루프는 그 질문을 결정 필요로 세지 않고, 보드에는 아래 3 의 기다림 표시만 남는다(스펙 REQ22).

#### 원격 쪽 흐름

1. worker 의 `--decision` 질문은 지금처럼 상주 루프가 수락 답을 보내 worker 를 기다리게 하고 `DECISION-PENDING` 으로 원격 코디네이터를 깨운다. 코디네이터가 스스로 물을 일(머지 보류, 범위 변경)도 같은 다음 단계로 간다.
2. 코디네이터는 `AskUserQuestion` 을 쓰지 않고 `orch relay ask <항목> --question-file <파일> [--kind confirm] [--dispatch <d> --message <질문 id>]` 를 부른다. 명령이 받은 인계 기록을 찾고(없으면 거절), 결정 블록 형식과 4개 한도를 `core/decision-blocks.ts` 로 검사하고, 비공개 낱말 검사를 한 뒤 기록을 만들고 보낸다. `RELAY-SENT <번호> <환경>` 을 낸다.
3. 같은 항목에 같은 해시의 열린 질문이 이미 있으면 새 번호를 만들지 않는다. 기록의 `worker` 를 새 dispatch 와 질문 id 로 바꾸고 `RELAY-SAME <번호>` 를 낸다. 끊긴 worker 를 다시 띄워 같은 결정을 다시 묻는 경우다. 본문이 다르면 새 번호다. 코디네이터가 다시 띄우는 지시서의 재개 절에는 그 항목의 열린 질문 번호를 적어, 새 worker 가 이미 물은 결정을 기다리게 한다.
4. 보낸 뒤 그 항목의 열린 질문이 이것뿐이면 보드 항목의 첫 미완료 단계를 `wait "맥에 질문을 전하고 답을 기다린다"` 로 바꾸고 원래 상태를 `stepMark` 에 남긴다. 그 항목의 마지막 열린 질문이 닫힐 때 `stepMark` 대로 돌린다. 되돌리기 전에 끊기면 닫힌 질문에 `stepMark` 가 남으므로 다음 `relayTick` 이 이어서 돌린다.
5. 결정 블록에 `시안:` 줄이 있으면 명령이 거절한다. 원격 파일은 맥이 읽지 못하기 때문이다. 코디네이터는 시안을 작업 브랜치에 push 하고 그 GitHub 주소로 바꿔 다시 부른다. 본문에 이 머신의 절대경로가 있어도 같은 이유로 거절한다.
6. 확인 요청(`kind: confirm`)의 본문은 작업 브랜치에 push 한 문서의 GitHub 주소와 목표, 범위 밖, 요구사항, 결정의 요약이다(스펙 DECISION44). worker 의 스펙 확인 요청을 코디네이터가 옮기므로 보통 `--dispatch` 와 `--message` 가 있다. 명령은 본문에 `https://github.com/` 주소가 있는지만 확인한다. 답은 맥에서 쓰는 꼴 그대로(`사용자 확인: YYYY-MM-DD` 나 고칠 점)이고, 스펙의 `확인:` 줄은 지금처럼 그 답을 받은 worker 가 쓴다.
7. `[orch 답]` 을 받으면 `--sync` 가 잠금 안에서 기록이 `open` 일 때만 답을 적고 `answered`(`mac`)로 바꾼 뒤 받음(`applied`)을 보낸다. 이미 `answered`(`mac`)이고 답 해시가 같으면 같은 답이 다시 온 것이라 `applied` 를 다시 보낸다. 그 밖에 이미 닫혔으면 `already-closed` 다.
8. worker 에게 전하는 일은 잠금을 푼 뒤에 한다. `--sync` 와 상주 루프는 틱마다 `answered`(`mac`)이고 `deliveredAt` 이 없는 기록을 모두 찾아 전한다. 그래서 답을 기록한 직후 끊겨도 다음 틱이 이어서 전한다. 전하는 동안 인계 잠금과 다른 전달 잠금(`state/handoffs/.deliver.lock`)을 잡고, 잠금 안에서 기록을 다시 읽고 worker 의 메일함에 같은 답이 있는지 본 뒤 보낸다. 그래서 `--sync` 와 루프가 겹쳐도 한 질문의 답이 worker 에게 두 번 가지 않는다. 질문한 dispatch 가 있으면 `orch worker send --dispatch <d> --reply-to <질문 id>` 를 프로세스로 부르고, 짧은 출력이 `REPLIED`(깨운 것)나 `SENT` 이거나 메일함에 이미 답이 있을 때만 `deliveredAt` 을 적는다. 전하지 못하면 적지 않고 `RELAY-ANSWER <번호> <항목>` 을 주 Run 에 한 번 알린다. worker 가 끝나지 않았으면 다음 틱부터 알림 없이 다시 전하고, 끝났으면 한 번 더 알린 뒤 멈춘다. 코디네이터가 다시 띄운 worker 에게 `orch relay show <번호>` 의 답을 붙여 보내고 `orch relay show <번호> --delivered` 로 표시한다. 루프는 전하지 않은 답이 있으면 주 Run 이 바뀔 때마다(아래 맥 쪽 흐름 8 과 같은 기억) 같은 알림을 한 번 낸다(REQ20 의 재부팅).
9. 되물음(`type: followup`)이면 기록을 닫지 않고 받음(`open`)을 보낸 뒤 `RELAY-FOLLOWUP <번호>` 로 코디네이터를 깨운다. 코디네이터는 답을 쓴 본문으로 `orch relay ask --revise <번호>` 를 불러 다음 버전을 보낸다.
10. 사용자가 원격 코디네이터 세션에서 직접 답하면 코디네이터는 worker 에게 전하기 전에 `orch relay close <번호> --answer <답>` 을 먼저 부른다. 잠금 안에서 기록이 `open` 이면 `closed`(`session`)로 바꾸고 `RELAY-CLOSED-HERE <번호>` 를 낸 뒤 `[orch 질문 닫힘]` 을 보낸다. 이 줄을 받은 뒤에만 코디네이터가 worker 에게 전한다. 이미 `answered` 면 `RELAY-ALREADY-CLOSED <번호> 맥의 답을 이미 적용했다` 를 내고 1 로 끝나며, 코디네이터는 원격 세션에서 사용자에게 그 사실을 알린다.
11. 사용자가 worker 세션에 직접 답해도 같은 순서를 지킨다. `relay ask` 는 질문한 worker 에게 "질문 <번호> 을 맥에 전했다. 이 세션에서 직접 답을 받으면 적용하기 전에 `orch relay close <번호> --by worker --answer <답>` 을 부른다" 를 `orch worker send --no-reply` 로 알린다. worker 는 그 명령이 `RELAY-CLOSED-HERE` 를 낸 뒤에만 그 답으로 이어 간다. `RELAY-ALREADY-CLOSED` 면 맥의 답이 먼저 기록된 것이라, 그 답을 기다려 따르고 사용자에게 세션의 답은 적용하지 않았다고 알린다. 그래서 8 의 전달과 worker 세션의 답 가운데 잠금 안에서 기록을 먼저 바꾼 쪽 하나만 적용된다.

#### 맥 쪽 흐름

1. `--sync` 가 `[orch 질문]` 을 받으면 `relay` 기록을 만들고 승인 카드 `relay-<번호>` 를 올린다. 종류는 `spec`, 제목은 `[원격 <환경>] <이슈 제목> 질문`, 미리보기는 `previews/relay-<번호>/r<버전>.md` 에 쓴 본문, `--keep-open`, `then` 은 `orch relay answer <번호>` 다. 원본 보드 항목은 인계 때 내려가 없으므로 독립 카드다(스펙 DECISION47). 주 Run 에 `RELAY-QUESTION <번호> <환경> <이슈>` 를 바로 알리고 받음(`open`)을 보낸다. 카드를 올리지 못하면 받음을 보내지 않고 메시지를 처리하지 않은 채 둔다.
2. `kind: notice` 카드의 `then` 은 "원격 인스턴스 세션에서 답한다" 이고, `orch relay answer` 는 알림 종류에 답을 보내지 않고 거절한다.
3. 맥 코디네이터는 맥 worker 의 결정 질문과 같은 절차(`references/replying.md`)로 `AskUserQuestion` 에 블록을 옮겨 묻는다. 확인 요청이면 링크와 요약을 보이고 확인을 묻는다.
4. 답은 `orch relay answer <번호> (--answer <줄> | --answer-file <파일>) [--followup] [--via chat|card]` 로 보낸다. 결정 질문이면 답 줄 수를 `core/decision-blocks.ts` 로 대조해 빠진 번호를 `MISSING` 으로 낸다. 비공개 낱말 검사 뒤 보내고, 카드를 닫는다(`--via chat` 이면 이유 `chat`, `card` 면 `done`, 기본 `chat`). `RELAY-ANSWERED <번호>` 를 낸다.
5. 같은 번호의 다음 버전이 오면 카드 미리보기를 새 버전으로 바꾸고 다시 알린다. 카드 id 는 그대로라 카드가 둘이 되지 않는다.
6. `[orch 질문 닫힘]` 을 받으면 기록을 `closed` 로 바꾸고 카드를 닫은 뒤 `by` 에 맞춰 알린다. `session` 과 `worker` 는 `RELAY-CLOSED <번호> 원격 세션에서 답했다`, `pull` 은 `RELAY-CLOSED <번호> 맥으로 가져왔다` 다. 코디네이터는 그 질문을 사용자에게 다시 묻지 않는다. 질문 기록이 아직 없으면(카드를 올리지 못해 질문을 미룬 경우) 그 상대로 보낸 인계의 질문일 때 버전 0 의 닫힌 기록을 먼저 남긴다. 나중에 처리하는 질문은 이 기록을 보고 `already-closed` 로 회신하고 카드를 열지 않는다.
7. 답의 받음 회신이 `already-closed` 면 `RELAY-LATE <번호>` 를 알린다. 코디네이터는 사용자에게 그 답이 적용되지 않았고 바꾸려면 새로 지시하라고 전한다(스펙 DECISION41). `applied` 가 다시 오면 아무것도 하지 않는다.
8. 루프가 지난번에 알린 주 Run(`state/relay/notice.json`)과 지금 주 Run 이 다른 것을 볼 때(처음 도는 루프 포함), 답하지 않은 `relay` 기록마다 카드의 `run` 을 지금 주 Run 으로 옮기고 `RELAY-QUESTION` 을 한 번 다시 알린다. 새 세션이 열린 질문을 모르는 일을 막는다.

#### 다시 보내기와 주소 변경

`relayTick` 은 상주 루프가 `--sync` 뒤에 부른다. 기준 시각과 횟수는 인계 다시 보내기(`retryAction`)와 같은 30분 한 번이다. 판단은 `core/relay.ts` 의 순수 함수가 한다.

| 보내는 것 | 받음 회신 없이 30분 | 다시 보낸 뒤 30분 |
| --- | --- | --- |
| 원격의 질문 | 같은 번호와 버전으로 한 번 다시 보낸다 | 보드 단계를 `wait "맥이 응답하지 않아 답을 기다린다"` 로 바꾸고(보드는 기다림 조건에 마침표를 받지 않는다) 주 Run 에 한 번 알린다. 기다림은 계속한다. 뒤에 받음이 오면 단계를 4 의 표시로 돌린다 |
| 원격의 닫힘 알림 | 한 번 다시 보낸다 | 주 Run 에 한 번 알린다 |
| 맥의 답 | 같은 답을 한 번 다시 보낸다 | 주 Run 에 `RELAY-UNACKED <번호>` 를 한 번 알린다 |
| 맥의 가져오기 | 한 번 다시 보낸다. 성공은 되돌아온 인계를 받거나 `[orch 되돌림 실패]` 를 받은 것이다 | 주 Run 에 한 번 알린다 |

- 받음 회신을 받은 질문은 답이 올 때까지 기한 없이 기다린다(스펙 DECISION38). 넘김 장부는 이슈가 닫힐 때까지 그 기능을 세므로 상한도 계속 차지한다(스펙 DECISION43). 장부 규칙은 바꾸지 않는다.
- `--sync` 가 주소를 바꿀 때(`adoptAddress`) 그 상대의 기록 가운데 답을 받지 못한 원격 질문, 받음을 받지 못한 닫힘 알림과 맥 답에 같은 잠금 안에서 `resendDue` 를 적는다. 다음 `relayTick` 이 새 주소로 보내고, 무응답 시각은 그때부터 다시 센다.

#### 루프에서 도는 자리

PR2 의 `distributeTick` 은 분배가 꺼졌거나 설정이 틀리면 `--sync` 전에 끝난다. 질문 전달은 분배 설정과 관계없어야 하므로 새 함수 `relaySyncTick` 을 같은 루프 단계의 맨 앞에 둔다.

- 도는 조건은 이 저장소에 끝나지 않은 질문 기록이 있거나, 넘김 장부에 이 저장소의 끝나지 않은 줄이 있거나, 받은 인계 기록 가운데 이슈가 열린 것이 있을 때다. 틱마다 GitHub 를 조회하지 않으려고 받은 기록은 가져오기로 되돌리지 않은 것을 이슈가 열린 것으로 보고, 회신 전인 보낸 기록도 센다. 분배를 켠 저장소는 지금처럼 늘 돈다. 그 밖의 저장소의 두 맥 동작은 바꾸지 않는다.
- 하는 일은 `--sync`, `relayTick`, 주소 변경 알림(`lib/address-notice.ts`)이다. 분배를 켠 저장소에서는 `distributeTick` 이 이 셋을 다시 부르지 않는다.
- PR2 전에 사람이 직접 넘긴 인계는 장부에 줄이 없을 수 있다. 장부 다시 만들기(끝나지 않은 보낸 기록으로 줄 만들기)를 분배를 켠 저장소만이 아니라 보낸 기록이 있는 모든 저장소의 이 함수에서 한다.
- GitHub 에 연결되지 않는 틱(`ghTickOffline`)에도 이 함수는 돈다. 그때 `--sync` 는 질문 전달 제목만 처리하고(`--relay-only`), GitHub 조회가 필요한 인계 요청과 회신은 다음 틱으로 미룬다.

#### 비공개 낱말 검사에 걸린 질문과 답

- `orch relay ask` 와 `answer` 는 걸리면 보내지 않고 `RELAY-PRIVATE <번호> <자리>` 를 내며 1 로 끝난다. 낱말 값은 내지 않는다. 코디네이터가 걸린 자리를 뜻을 바꾸지 않고 풀어 써 다시 부른다.
- 원격 쪽이 다시 걸리면 `orch relay ask --fallback` 을 부른다. 본문 대신 고정 문장 `질문은 원격 인스턴스 세션에서 본다.` 를 `kind: notice` 로 보낸다. 맥은 그 문장으로 카드를 올리고, 사용자는 맥의 Orca 화면으로 원격 세션을 열어 답한다. 원격 코디네이터는 그 답을 받으면 원격 쪽 흐름 10 의 `close` 를 부른다.
- 맥 쪽이 다시 걸리면 `answer` 가 `RELAY-ANSWER-BLOCKED <번호> 원격 인스턴스 세션에서 답한다` 를 낸다. 카드는 열어 두고, 원격의 `[orch 질문 닫힘]` 이 오면 닫힌다.

#### 가져오기

- 맥 코디네이터가 `orch board handoff --pull <인계 번호>` 를 부른다. 그 번호의 보낸 기록이 있고, 넘김 장부의 그 줄이 끝나지 않았고(이슈가 열려 있고 되돌아오지 않음), 상대가 환경으로 알아보는 상대여야 한다. 보낸 기록은 회신 뒤 `done` 이므로 기록 상태로는 정하지 않는다. 기록에 `pullRequestedAt` 을 적고 `[orch 가져오기]` 를 보낸다. 다시 보내기는 위 표의 `pullRetriedAt`, `pullNoticedAt` 으로 센다.
- 원격 쪽 `--sync` 는 받은 기록에 `pullRequestedAt` 을 적고, 그 기능의 열린 질문 기록을 `closed`(`pull`)로 닫아 `[orch 질문 닫힘]` 을 보낸 뒤, 잠금을 풀고 PR3 의 되돌림 순서를 부른다.
- 되돌림이 실패하면 지금처럼 `[orch 되돌림 실패]` 를 보내되, 같은 이유는 받은 기록의 `pullFailedReason` 과 비교해 한 번만 보낸다. 다음 `--sync` 가 자동으로 이어 가는 것은 커밋이나 push 실패, 독립 검증 기록을 보내지 못한 실패처럼 다시 해 볼 만한 이유일 때만이다. 진행 중 변경이 비공개 낱말 검사에 걸렸거나 낱말 목록이 없으면 자동으로 이어 가지 않고, 원격 코디네이터가 고친 뒤 `--return` 을 부른다. 검증 기록에 비공개 낱말이 있는 실패는 검증 기록을 보내지 못한 실패로 다루어 계속 다시 시도한다.
- 맥 쪽 `--sync` 는 되돌아온 인계를 받으면 지금처럼 `returned: true` 를 적고 장부 줄을 끝낸다. 그 기능의 `relay` 기록과 카드도 닫는다. 질문이 남아 있었으면 맥에서 이어 뜬 worker 가 다시 묻는다.

#### 밤사이 기록

사람 없는 원격 인스턴스(`machine.unattended`)에서는 폴더 역할 기능의 밤사이 기록을 쓰지 않는다(DECISION29, 사용자 2026-12-12).

- `orch night add` 는 세 절 모두 거절하고 `NIGHT-UNATTENDED 사람 없는 인스턴스는 밤사이 기록을 쓰지 않는다. 물을 것은 orch relay ask 로 맥에 전한다` 를 내며 1 로 끝난다.
- `orch night morning`, 아침 처리 훅, 상주 루프의 아침 알림 단계, `orch doctor` 의 `NIGHT-LOG` 줄은 이 머신에서 아무것도 하지 않는다.
- 원격 코디네이터는 사용자 결정을 대신 정하지 않으므로 "대신 정한 결정" 이 생기지 않는다. 처리한 알림과 막힘은 원격 세션 화면에만 남는다.
- 폴더 역할 스펙의 "사용자 대신 정하거나 묻기를 미룰 때마다 기록한다" 와 어긋나므로, 그 스펙과 이 기능의 스펙에 이 예외를 적는다(아래 "다른 기능의 규칙 변경").

### 원격 인스턴스 준비 요청 목록(PR3, 일부 PR1)

코디네이터가 인스턴스를 맡은 저장소의 메인 세션에 요청할 항목이다. 이 기능은 원격 인스턴스에 접속하거나 그 저장소를 고치지 않는다.

| 항목 | 요청 내용 | 확인할 요구사항 |
| --- | --- | --- |
| 실행 계정 | 운영 계정과 다른 Linux 계정. `docker` 그룹 없음, 운영 체크아웃과 비밀값 폴더에 읽기 권한 없음 | REQ14 |
| 자원 상한 | 그 계정의 systemd user slice 에 `CPUQuota`, `MemoryMax`, 낮은 `CPUWeight` 를 건다 | REQ14, REQ15 |
| Orca 서버 | 그 계정으로 Orca 서버를 돌리고 사설망 주소에서만 연다. 부팅 때 자동 시작(systemd user 서비스와 linger) | REQ11, REQ14, REQ16 |
| 코디네이터 자동 시작 | 원격 인스턴스 Orca 가 시작할 때와 코디네이터 세션이 끝났을 때 저장소별 Claude 코디네이터 세션을 다시 띄우고, 그 세션이 `orch loop start` 를 부르게 하는 설정. Orca 가 끝난 세션을 다시 띄울 수 있는지 먼저 확인하고, 안 되면 그 대안을 같이 정한다 | REQ16 |
| 맥 쪽 등록 | 맥 Orca 에 원격 인스턴스 환경 페어링. 맥의 머신 정책 `peers`(`devices` 포함)와 `repos`(`match: "environment"`), 저장소 경계 설정에 원격 인스턴스 상대를 추가 | REQ11 |
| 원격 인스턴스 쪽 경계 | 원격 인스턴스 계정의 머신 정책(`role: personal`, `self`, 맥을 `devices` 와 `match: "environment"` 로 둔 상대)과 저장소 경계 설정. 정식 훅이 그 계정의 Claude 에 적용되는지 점검 | REQ11, REQ12 |
| 비공개 낱말 목록 | 원격 인스턴스 계정의 `~/.config/orch/private-words.txt`. 맥의 목록과 같은 내용 | REQ12, REQ6 |
| 에이전트 계정 | 원격 인스턴스 Orca 계정 관리에 개인 Claude, Codex 계정 로그인. 회사 계정 없음 | REQ17 |
| GitHub | 그 계정의 `gh` 로그인(개인 계정)과 push 권한, 대상 저장소 체크아웃 | REQ12, REQ13 |
| 런타임 | node, JDK(저장소 `remote.jdk`), Playwright 브라우저와 시스템 라이브러리, git. Gradle 사설 저장소를 쓰면 그 계정의 `~/.gradle/gradle.properties` | REQ9, REQ10 |
| 원격 검사 별칭 | 맥의 ssh 별칭이 새 계정으로 접속하게 바꾼다. 바꾸기 전 PR1 확인은 지금 별칭으로 한다 | REQ9, REQ14 |
| 머신 설정 | 원격 인스턴스 계정의 `machine.unattended: true`. 필요하면 `capacity.worker_max` | REQ15 |
| 저장소 설정 | 원격 인스턴스 체크아웃마다 `distribute.enabled: true`. 원격 인스턴스 머신 설정에는 `distribute.instances` 를 두지 않아 받기만 하고 다시 넘기지 않는다 | REQ5, REQ4 |

## 실패와 일관성

| 경계 | 처리 |
| --- | --- |
| 원격 준비 실패(PR1) | JDK, 브라우저 리비전, Gradle 캐시 준비가 실패하면 종료 코드 70 이고, heavy-slot 이 처음 등록 순서로 맥 대기열에서 돌린다. 검사 자체의 실패는 그대로 실패다. [맥 전체 부하 설계](../machine-load/design.md) DECISION11 의 끝 표시 규칙을 그대로 쓴다. Gradle toolchain 이 원격에서 다른 JDK 를 찾다 실패하는 것은 검사 실패로 보고된다. 준비 목록이 JDK 를 맞추게 하는 까닭이다 |
| Gradle 캐시 동시 쓰기(PR1) | 같은 해시의 캐시를 두 검사가 함께 쓰는 것은 Gradle 의 캐시 잠금이 맡는다. 오래된 해시 폴더는 사용 표시가 14일 지난 것만 지워, 도는 검사의 폴더를 지우지 않는다 |
| 두 저장소가 같은 상대를 고름(PR2) | 세기, 고르기, 장부 쓰기를 머신 공용 잠금 안에서 한다. 잠금 밖의 이슈 만들기와 전송이 실패하면 장부 줄을 지운다 |
| 분배와 띄우기의 경쟁(PR2) | 분배 단계는 대기 목록 재시도 잠금(`launch-wait-replay.lock`)을 잡고 판단부터 항목 삭제까지 한다. `launch-queue` 단계가 같은 항목을 동시에 띄우지 않는다. 인계 송신은 기존 저장소 인계 잠금 안에서 돈다 |
| 인계 송신 실패(PR2) | 인계 기록이 남기 전 실패는 대기 항목과 장부를 되돌린다. 기록이 남은 뒤 실패는 대기 항목을 지우고 `recordedAt` 기준 재시도와 알림으로 이어 간다. 그 기록은 이 맥의 시작도 막으므로(`activeHandoff`) 기능 하나가 두 곳에서 뜨지 않는다 |
| 이슈 만들기 뒤 실패(PR2) | 이슈와 맡음은 남고 대기 항목도 남는다. 다음 틱은 이슈가 있는 기능으로 다시 판단한다 |
| 무응답 상대(PR2) | 장부에 기록 시각부터 세므로 무응답 상대에 계속 보내지 않는다. 자동 해제는 하지 않는다(두 맥 스펙 DECISION14) |
| 설정 오류(PR2) | 분배 절이 틀리면 그 절만 쓰지 않고 이유를 한 번 알린다. `capacity` 읽기, 대기 목록 재시도와 띄우기는 계속 돈다 |
| 되돌림 중 실패(PR3) | worker 를 멈춘 뒤 커밋, 검사, push 가 실패하면 워크트리를 그대로 두고 원래 맥에 실패 이유만 보낸다. 같은 명령을 다시 부르면 이어 간다 |
| 다시 뜬 원격 인스턴스(PR3) | 받은 기록, 보드, 장부는 원격 인스턴스 계정 디스크에 남아 다시 뜬 루프가 이어 간다. 끊긴 worker 는 기존 끊긴 worker 규칙을 따른다 |
| 질문과 답이 엇갈림(PR4) | 질문 기록의 상태는 저장소 인계 잠금 안에서 `open` 일 때만 바뀐다. 원격 세션의 `close` 와 `--sync` 의 답 적용이 겹쳐도 먼저 잠금을 잡은 쪽만 적용하고, 그쪽만 잠금을 푼 뒤 worker 에게 전한다. 다른 쪽은 `already-closed` 로 끝난다. 같은 맥 답이 다시 오면 `applied` 를 다시 보내 거짓 `RELAY-LATE` 가 나지 않는다 |
| 같은 질문이나 답이 두 번 옴(PR4) | 질문 번호와 버전으로 알아본다. 맥은 기록과 카드를 다시 만들지 않고, 원격은 답을 두 번 전하지 않는다. 받음만 다시 보낸다 |
| 맥이 꺼져 있음(PR4) | 원격은 30분 뒤 한 번 다시 보내고 그 뒤 보드에 무응답을 표시한 채 기다린다. 맥 세션이 다시 뜨면 주소 변경(PR3)이 원격의 `resendDue` 를 채워 질문이 새 주소로 다시 간다. 기능은 되돌리지 않는다 |
| 원격이 다시 뜸(PR4) | 질문 기록은 디스크에 남는다. 다시 뜬 루프의 주소 변경이 맥의 `resendDue` 를 채워 받지 못한 답이 다시 온다. 이미 받았지만 worker 에게 전하지 못한 답은 루프가 틱마다 다시 전한다. 질문한 worker 가 끝났으면 `RELAY-ANSWER` 알림으로 코디네이터가 새 worker 에게 전한다. 답을 기록하거나 질문을 닫은 뒤 보드 단계를 되돌리기 전에 끊겼으면 다음 틱의 `relayTick` 이 되돌린다 |
| 카드 올리기 실패(PR4) | 맥의 `--sync` 는 카드를 올리지 못하면 받음을 보내지 않고 그 메시지를 처리하지 않은 채 둔다. 다음 `--sync` 가 다시 처리하고, 원격은 받음이 없으니 다시 보내기로 이어 간다 |
| 가져오기 실패(PR4) | 같은 이유는 한 번만 맥에 알린다. 커밋이나 push 실패와 독립 검증 기록을 보내지 못한 실패만 다음 `--sync` 가 이어 가고, 진행 중 변경의 비공개 낱말 실패는 원격 코디네이터의 `--return` 을 기다린다 |
| 가져오기 중 질문(PR4) | 가져오기가 열린 질문을 먼저 닫고 되돌림을 시작한다. 되돌림이 끝나기 전에 맥의 답이 오면 `already-closed` 다. 맥에서 이어 뜬 worker 가 같은 결정을 다시 묻는다 |
| 배포 순서(PR4) | 질문 전달은 두 인스턴스가 모두 PR4 여야 한다. 맥이 옛 버전이면 `[orch 질문]` 을 처리하지 않아 받음이 없고, 원격은 무응답 표시로 사람이 알아챈다. 맥을 먼저 올린다 |
| 배포 순서 | 경계 설정 새 꼴은 옛 꼴을 읽으므로 한 인스턴스씩 올려도 된다. 두 인스턴스가 모두 PR2 이상이어야 브랜치 없는 인계를 받을 수 있다. 상대가 옛 버전이면 `-` 브랜치 요청을 거절하고 무응답 규칙으로 알린다 |

## 검증 전략

| ID | 검증할 경계와 증거 |
| --- | --- |
| REQ9 | 가짜 ssh 를 쓰는 기존 `tests/remote-run.spec.ts` 방식으로 원격 셸 본문을 실제 sh 로 돌린다. JDK 불일치(JAVA_HOME 과 PATH), 브라우저 리비전 없음이 70 으로 맥에 되돌아오는지, Gradle 해시와 `GRADLE_USER_HOME`, 데몬 끔, 오래된 캐시 지우기를 본다. 실제 확인은 준비를 마친 원격에서 작은 Gradle 프로젝트의 `./gradlew test` 와 Playwright 검사 하나를 heavy-slot 으로 돌려 출력과 종료 코드, 남은 임시 폴더와 프로세스 없음을 본다 |
| REQ10 | `remote-run-doctor.spec.ts` 에 `jdk`, `browsers` 를 둔 설정의 `REMOTE-READY` 줄을 더한다. 설정 검사 테스트에 틀린 값을 더한다 |
| REQ1, REQ2, REQ4 | `core/distribute.ts` 를 표 기반 단위 테스트로 본다. 대기 시간 직전과 직후, 순서와 상한, 저장소 순서와 머신 순서, 넘길 수 없는 이유마다 한 줄씩 둔다. 두 저장소 루프가 같은 상대를 동시에 고르는 경우를 임시 머신 폴더 하나로 재현해 상한을 넘지 않는지 본다 |
| REQ3 | 임시 머신 정책과 저장소 설정으로 허용되지 않은 저장소, 정책에 없는 id, 분배 꺼짐에서 인계를 부르지 않는지 본다. 머신 설정의 `distribute` 절이 틀려도 `workerMax()` 가 도는지 본다. 경계 판정 테스트(`multi-mac-policy.spec.ts`)에 상대 여럿과 옛 꼴을 더한다 |
| REQ5, REQ7, REQ8 | `handoff-*.spec.ts`(준비 도구 `handoff-world.ts`) 의 두 상태 폴더와 가짜 Orca 로 루프 단계를 시계를 바꿔 가며 돌린다. 받는 쪽 `--sync`, `recorded` 에서 멈춘 기록의 재시도, 30분 다시 보내기, 60분 알림, 사람이 보낸 인계는 다시 보내지 않음, 이슈 닫힘과 되돌아옴의 세기 감소, 사람이 넘긴 기록 세기를 본다. 교차 송신에 필요한 환경 변수가 없는 루프의 송신이 거부되고 알림이 가는지도 본다 |
| 인계 준비 표시 | `completion-watch` 테스트에 `preparing` 기록이 있는 항목의 완료 보고를 넣어 되돌리지 않고 한 번 알리는지, 표시가 없으면 지금처럼 되돌리는지 본다. `--prepare` 뒤 `--summary` 가 같은 번호로 이어 가는지, `--cancel` 이 `preparing` 만 지우는지, 장부가 `preparing` 을 세지 않는지 본다 |
| REQ6 | 가짜 `gh` 로 분배 진입점의 제목과 본문(스펙 있음, 없음, 목표 절 없음), 비공개 낱말에 걸린 제목, 낱말 목록 없음, 브랜치 없는 인계의 송수신을 본다 |
| REQ18 | `core/distribute.ts` 표 기반 테스트에서 사람 없는 인스턴스도 상한과 REQ4 조건만으로 골라지는지, 스펙 확인 전 단계와 지시서 읽기 실패도 넘어가는지, `needs-decision` 이유가 더는 나오지 않는지, 머신 설정의 `unattended` 키가 있어도 설정 오류가 아닌지 본다. 되돌아온 기능이 새로 등록한 띄우기여도 `received` 로 남는지 본다 |
| REQ12, REQ13 | `handoff-world.ts` 의 두 상태 폴더와 가짜 Orca 로 원격의 `relay ask` 부터 맥의 카드, `relay answer`, 원격의 답 적용과 worker 전달까지 한 번에 돌린다. 결정 블록 5개 거절, 답 줄 누락 `MISSING`, 확인 요청의 주소 없음 거절, 되물음의 다음 버전, 받은 인계 기록이 없는 항목의 거절을 본다. 머지 보류는 `orch relay --help` 안내라 문서 대조로 본다 |
| REQ19 | `core/relay.ts` 의 메시지 꼴 왕복 테스트와 틀린 꼴 거절, 등록하지 않은 장치나 다른 인계의 상대가 보낸 메시지를 `--sync` 가 건너뛰는지 본다. 경계 래퍼 테스트(`multi-mac-policy.spec.ts`)는 바꾸지 않고 그대로 통과해야 한다 |
| REQ20 | 시계를 바꿔 가며 30분 다시 보내기, 60분 무응답 표시와 보드 단계, 늦게 온 받음 뒤 표시 되돌림, 맥 답과 닫힘 알림과 가져오기의 다시 보내기, 주소 변경 뒤 `resendDue` 가 지금 경계 설정의 주소로 가는지 본다. 같은 번호, 버전, 해시의 중복이 카드 하나와 기록 하나로 남는지, 낮은 버전이 `stale` 인지, 정리 뒤에도 순번이 다시 쓰이지 않는지, 같은 해시의 다시 묻기가 `RELAY-SAME` 인지 본다. 끝난 dispatch 의 `no-wake` 나 `ENDED` 에서 `RELAY-ANSWER` 가 나고 다시 뜬 루프에서 한 번 더 나는지 본다. 분배를 끈 저장소와 GitHub 에 연결되지 않는 틱에서도 `relaySyncTick` 이 질문을 받는지 본다 |
| REQ21 | 비공개 낱말 목록 고정본으로 `ask` 와 `answer` 가 보내지 않고 자리만 내는지, `--fallback` 이 고정 문장만 보내는지, 맥의 두 번째 걸림이 안내 줄을 내고 카드를 열어 두는지 본다 |
| REQ22 | 가짜 승인 파일로 카드 id, 제목의 `[원격 <환경>]`, 버전이 바뀔 때 같은 카드의 미리보기 교체, 알림 종류 카드에 대한 답 거절, `--via` 에 따른 닫는 이유, 주 Run 이 바뀐 뒤 카드 `run` 옮기기, 답과 닫힘과 가져오기 뒤 카드 닫힘을 본다. 원격 쪽에서 전한 worker 질문이 결정 필요로 세지 않는지, 한 항목에 질문 둘이 열리고 순서를 바꿔 닫혀도 보드 단계가 원래 상태로 돌아오는지 본다. `시안:` 이 든 질문의 거절도 본다 |
| REQ23 | 원격 `close` 뒤 온 맥 답이 `already-closed` 와 `RELAY-LATE` 로 끝나고 worker 에게 가지 않는지, 맥 답 뒤 원격 `close` 가 `RELAY-ALREADY-CLOSED` 로 끝나는지, 같은 맥 답이 다시 오면 `applied` 인지, 맥이 닫힘을 받으면 카드를 닫고 `by` 에 맞는 `RELAY-CLOSED` 를 내는지 본다. 두 쪽이 같은 질문을 동시에 닫을 때 worker 전달이 한 번인지 가짜 `orch worker send` 호출 수로 본다. 맥 답이 기록된 뒤 worker 세션의 `close --by worker` 가 `RELAY-ALREADY-CLOSED` 로 끝나는지 본다 |
| REQ24 | 임시 git 저장소로 회신을 받아 `done` 인 보낸 기록에서도 장부 줄이 열려 있으면 `--pull` 이 보내지는지, 장부 줄이 끝났으면 거절하는지 본다. 원격 `--sync` 의 열린 질문 닫힘과 되돌림 실행, 비공개 낱말 실패가 한 번만 알려지고 자동으로 이어 가지 않는지, push 실패는 다음 `--sync` 가 이어 가는지, 가져오기 요청 없는 `--return` 거절, 되돌아온 기능의 분배 `received` 를 본다 |
| 밤사이 기록 | 머신 설정 `machine.unattended` 고정본에서 `orch night add` 가 세 절 모두 거절하고, 아침 처리 훅과 루프 단계와 doctor 줄이 아무것도 하지 않는지 본다. 밤사이 기록 구현이 먼저 머지됐을 때만 PR4 에 넣는다 |
| REQ12, REQ22 실제 확인 | 준비를 마친 원격 인스턴스에서 넘겨받은 기능의 worker 가 결정 질문을 하면 맥 보드에 카드가 오르고, 맥에서 답하면 원격 worker 가 이어 가는지 사람이 한 번 확인한다. 맥 코디네이터 세션을 끈 채 질문을 보내 30분 뒤 다시 보내기와 세션을 다시 띄운 뒤의 도착도 본다 |
| REQ16 | `multi-mac-policy.spec.ts` 와 `handoff-address.spec.ts` 에 `match: "environment"` 규칙을 더해, 새 터미널의 송신과 회신이 통과하는지, `devices` 에 없는 장치와 다른 저장소 세션이 막히는지, 주소 변경 메시지가 양쪽 방향에서 저장소 경계 설정의 주소만 바꾸고 머신 정책은 그대로인지, 바뀐 주소의 무응답이 다시 보내기로 이어지는지, `coordinators` 규칙은 지금처럼 대조하는지 본다 |
| REQ15 | `/proc/meminfo` 와 cgroup 파일 고정본(자기 cgroup 이 `max` 인 경우 포함)으로 Linux 메모리 비율을, 머신 설정으로 `worker_max` 기본 3 을 본다 |
| REQ11, REQ14, REQ16, REQ17 | 준비를 마친 뒤 사람이 확인한다. 원격 인스턴스 계정에서 orch 의 훅, 래퍼, 루프가 Linux 로 도는지(`orch doctor` 와 테스트용 인계 한 번), 맥 Orca 화면에서 원격 인스턴스 세션이 보이는지, 맥 코디네이터 에이전트의 원격 인스턴스 조회가 막히는지, 재부팅과 세션 재시작 뒤 다시 떴다는 메시지가 오고 맥의 저장소 경계 설정 주소가 바뀌어 인계가 이어지는지, 계정 격리(운영 폴더와 Docker 접근 거부)를 확인한다 |

## 다른 기능의 규칙 변경

| 기능 | 고칠 파일과 내용 | PR |
| --- | --- | --- |
| 두 맥 협업 | [design.md](../multi-mac/design.md) "인터페이스와 데이터" 의 "브랜치 없이 이슈만 다시 배정하는 동작은 이 인계에 포함되지 않는다" 를 브랜치 없는 인계로 고치고, 저장소 설정의 상대를 목록으로 적는다. 인스턴스 분배 안내에 분배를 켠 저장소의 루프 `--sync` 와 상대 여럿을 적는다 | PR2 |
| 두 맥 협업 | [design.md](../multi-mac/design.md) "실패와 일관성" 의 시작과 송신 행에 송신 상태 `preparing` 과 되돌리기 금지를 더하고, 인계 안내(`orch board handoff --help`)에 `--prepare` 순서를 적는다 | PR2 |
| 두 맥 협업 | 상대 코디네이터를 알아보는 방법(DECISION16)을 [design.md](../multi-mac/design.md) "훅과 설정" 과 상대 등록 안내(`orch distribute --help`)에 반영한다 | PR3 |
| 이슈 추적 | [design.md](../issue-tracking/design.md) 에 분배 진입점(위 표)과, 받은 인계로 맡은 이슈를 연결 상태로 기록하는 규칙을 더한다 | PR2 |
| 맥 전체 부하 | 무거운 검사 안내 "원격 실행" 에 Gradle 과 브라우저 준비를 더하고, `local_only` 예시의 `playwright` 를 화면 비교 검사 예로 바꾼다. 대기 목록 항목의 새 칸은 `lib/launch-queue.ts` 머리 주석에 적는다 | PR1, PR2 |
| 두 맥 협업 | [design.md](../multi-mac/design.md) "인터페이스와 데이터" 의 메시지 목록에 질문 전달 제목 넷과 `[orch 가져오기]` 를 더하고, 경계가 여는 호출은 그대로라고 적는다. 인계 안내의 `--return` 줄을 가져오기 전용으로 고치고 `--pull` 과 `orch relay` 를 더한다. 되돌림 안내("되돌림은 사람 없는 인스턴스의 코디네이터가 사용자 결정 질문을 받았을 때 쓴다")는 지운다 | PR4 |
| 사람 없는 인스턴스 안내 | `orch relay --help` 안내의 "받는 일" 에서 단계 제한을 지우고, "사용자 결정이 필요할 때" 를 `orch relay ask` 절차로 바꾼다. "되돌림이 실패했을 때" 는 가져오기가 실패했을 때로 바꾸고, 밤사이 기록을 쓰지 않는다는 줄을 "하지 않는 일" 에 더한다. 설계 절 이름 "홈서버 코디네이터" 를 가리키는 글(이 문서, `board/board-handoff.ts`, `lib/address-notice.ts` 머리 주석)을 지금 절 이름으로 고친다 | PR4 |
| 결정 질문 중계 | `skills/orch/references/replying.md` 에 원격 인스턴스 질문(`RELAY-QUESTION`)도 맥 worker 질문과 같은 절차로 묻고 `orch relay answer` 로 답한다는 절과, `RELAY-CLOSED`, `RELAY-LATE`, `RELAY-UNACKED`, `RELAY-ANSWER-BLOCKED` 의 할 일을 더한다 | PR4 |
| 폴더 역할(밤사이 기록) | [spec.md](../orch-folder-roles/spec.md) REQ6 과 [design.md](../orch-folder-roles/design.md) "밤사이 기록" 에 사람 없는 원격 인스턴스는 기록과 아침 처리를 하지 않는다는 규칙(이 설계 DECISION29)을 더한다. 코드는 `orch night` 과 훅, 루프 단계, doctor 줄이 `machine.unattended` 를 보고 멈추게 한다. 밤사이 기록 구현 PR 과 PR4 가운데 나중에 머지되는 쪽이 넣는다 | PR4 |
| 설정 스키마 | [data-schema.md](../../../data-schema.md) 에 `remote.jdk`, `remote.browsers`(PR1), 머신 설정 `distribute` 와 저장소 `distribute`, 경계 설정 `peers`, 머신 폴더 넘김 장부(PR2), 머신 설정 `machine`(PR3), 질문 기록 `state/relay/`(PR4)를 더하고, 머신 설정 인스턴스 항목의 `unattended` 를 쓰지 않는 키로 적는다(PR4) | PR1, PR2, PR3, PR4 |

## PR4 경계와 바꿀 파일

PR4 하나로 REQ12, REQ13, REQ18 의 변경과 REQ19 부터 REQ24 까지를 낸다. 코드 경로는 `skills/orch/scripts/` 기준이다.

- 새 파일: `core/relay.ts`, `core/decision-blocks.ts`, `lib/relay-records.ts`, `lib/relay.ts`, `relay/orch-relay.ts` 와 각 테스트.
- 고칠 코드: `board/board-handoff.ts`(질문 전달 제목 넘기기, `--pull`, `--return` 제한, 주소 변경 때 `resendDue`), `lib/handoff-records.ts`(가져오기 메시지 꼴, `pullRequestedAt`), `core/distribute.ts` 와 `lib/distribute.ts`(단계 조건 지우기, `received` 예외 지우기, `--sync` 조건, `relayTick` 부르기), `worker/worker-ask.ts`(결정 블록 함수를 새 core 모듈에서 읽기), `lib/commands.ts`(명령 등록), `loop/steps/distribute.ts`(`relaySyncTick` 을 먼저 부르고 GitHub 에 연결되지 않는 틱에도 그것만 부르기), `cleanup/steps/state.ts`(`state/relay/` 정리). `worker/send-to-worker.ts` 와 `lib/questions.ts` 는 고치지 않고 프로세스와 기존 함수로 부른다.
- 고칠 문서: 사람 없는 인스턴스 안내, 인스턴스 분배 안내, 답하기 안내, [두 맥 협업 설계](../multi-mac/design.md), [설정 스키마](../../../data-schema.md), 그리고 이 설계를 절 이름으로 가리키는 머리 주석.
- 밤사이 기록 코드(`orch night`, 아침 처리 훅, 루프 단계, doctor 줄)의 `machine.unattended` 멈춤은 밤사이 기록 구현이 먼저 머지됐을 때만 PR4 에 넣는다. 아니면 그 구현 PR 이 이 설계 DECISION29 를 따른다.
- 바꾸지 않는 것: 경계 래퍼와 머신 정책 판정, 넘김 장부의 세기와 끝내기, 인계 요청과 회신의 메시지 꼴, 승인 카드 파일 꼴.
- 배포 순서: 맥을 먼저 올리고 원격 인스턴스를 올린다. 둘 다 올리기 전에는 원격 코디네이터의 안내를 바꾸지 않는다. 안내는 플러그인과 함께 배포되므로, 원격 쪽에서 `orch relay ask` 가 맥에서 받음을 받지 못하면 무응답 표시로 알 수 있다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | Gradle 의존성 캐시 자리 | 빌드 설정 파일 해시마다 `GRADLE_USER_HOME` 을 두고 14일 쓰지 않은 것은 지운다 | 작성자 | 스펙 REQ9 가 "빌드 설정 내용별" 을 정했다. 해시별 캐시는 GB 단위라 지우는 기준을 둔다 |
| DECISION2 | 원격에 남는 Gradle 프로세스와 임시 파일 | 데몬을 끄고 JVM 임시 폴더를 검사 TMPDIR 로 돌린다 | 작성자 | 기존 원격 실행 규칙은 캐시 말고는 남기지 않는다. 데몬은 프로세스 그룹을 벗어나 trap 으로 끌 수 없다 |
| DECISION3 | 브라우저 준비 확인 | Playwright 패키지가 정한 리비전 폴더가 있는지만 보고 내려받지 않는다 | 작성자 | 이름만 보면 옛 리비전에서도 통과해 검사 실패로 보고된다. 준비 단계가 내려받기로 길어지지 않게 설치는 준비 목록으로 요청한다 |
| DECISION4 | 분배 판단 자리 | 순수 판단은 `core/distribute.ts`, 실행은 `lib/distribute.ts`, 호출은 새 루프 단계 | 작성자 | 저장소의 core 와 lib 층 나누기를 따르고, 판단을 시계와 파일 없이 표 기반으로 테스트한다 |
| DECISION5 | 대기 항목과 기능 연결 | 등록 때 보드 등록과 같은 찾기로 항목을, 기존 단계 파서로 단계를 적는다. 항목이 없으면 넘기지 않는다 | 작성자 | 지시서는 `보드 항목 id:` 줄 없이도, frontmatter 로도 쓴다. 보드 항목 없이는 기능 단위 인계를 할 수 없다 |
| DECISION6 | 사람 없는 인스턴스 표시 | 받는 쪽 `machine.unattended` 만 쓴다. 보내는 쪽 인스턴스 항목의 `unattended` 는 PR4 부터 받기만 하고 쓰지 않는다 | 작성자 | 보내는 맥은 상대 상태를 읽지 못한다(스펙 DECISION5). PR2 에서는 보내는 쪽 표시로 단계 조건을 걸었으나 스펙 DECISION35 로 그 조건이 없어졌다. 받는 쪽은 자기 상한, 질문 전달, 밤사이 기록 끄기에 같은 사실이 필요하다 |
| DECISION7 | 남은 단계가 구현과 검증인지 판단 | PR4 에서 지운다. 사람 없는 인스턴스도 단계와 관계없이 넘긴다 | 작성자 | 스펙 DECISION35 가 DECISION28 을 대신했다. PR2 에서는 첫 미완료 단계와 기준 브랜치의 확인한 스펙, 기술 설계로 판단했다 |
| DECISION8 | 받는 쪽 인계 처리 | 분배를 켠 저장소의 상주 루프가 틱마다 `--sync` 를 부른다. 분배를 켜지 않은 저장소는 지금처럼 코디네이터가 부른다 | 작성자 | 스펙 REQ7 은 보내는 쪽이 회신을 봐야 하고, 사람 없는 원격 인스턴스는 받기를 자동으로 해야 한다. 분배를 켜지 않은 저장소의 두 맥 협업 동작은 바꾸지 않는다 |
| DECISION9 | 상대 여럿의 경계 설정 꼴 | 저장소 설정을 `peers` 목록으로 바꾸고 옛 `peer` 를 읽는다. 머신 정책은 같은 저장소 규칙 여럿을 받는다 | 작성자 | 스펙 DECISION33 을 판정 규칙을 바꾸지 않고 따른다. 옛 꼴을 읽어 인스턴스마다 따로 올릴 수 있다 |
| DECISION10 | 자동 이슈 | 이슈 추적 PR 을 선행 조건으로 두고, `lib/issues.ts` 에 분배 진입점을 더한다 | 작성자 | 이슈 만들기의 소유는 이슈 추적이다. 같은 모듈에서 비공개 낱말 검사와 맡음을 한 곳에 두고, 다른 점은 스펙 REQ6 이 정한 제목과 본문, 켜기 조건뿐이다 |
| DECISION11 | 송신 뒤 실패의 대기 항목 | 인계 기록이 남으면 대기 항목을 지우고 기록 시각 기준으로 다시 보낸다 | 작성자 | 이 맥에서 다시 띄우면 같은 기능을 두 인스턴스가 맡을 수 있다. `recorded` 에서 멈춘 기록도 재시도와 알림으로 이어 가 기능이 멈춘 채 남지 않는다 |
| DECISION12 | 사용자 결정 질문이 생겼을 때 | 되돌리지 않고 `orch relay ask` 로 맥에 전하고 기다린다. 사용자가 원격 세션에서 먼저 답하면 그 답으로 이어 가고 질문을 닫는다 | 작성자 | 스펙 DECISION36 과 DECISION41 을 따른다. PR3 에서는 질문을 받는 즉시 되돌렸다 |
| DECISION13 | 원격 인스턴스 worker 상한 기본값 3 의 자리 | `machine.unattended` 가 참이면 `capacity.worker_max` 기본값을 3 으로 한다 | 작성자 | 스펙 DECISION19 의 "기본값" 을 준비 목록 하나를 빠뜨려도 지키게 한다 |
| DECISION14 | Linux 의 상태 판단 | `/proc/meminfo` 와 계정 cgroup 상한 가운데 작은 여유를 쓰고, CPU 는 장비 전체로 잰다. 실행 등급은 `nice -n 10` | 작성자 | 스펙 DECISION31 은 장비 전체로 재라고 정했다. cgroup 상한을 넘으면 장비에 여유가 있어도 그 계정이 먼저 죽으므로 함께 본다 |
| DECISION15 | 상한을 세는 자리 | 머신 폴더의 넘김 장부를 머신 공용 잠금 안에서 센다 | 작성자 | 스펙 DECISION4 의 상한은 "이 맥이" 넘긴 수다. 인계 기록은 저장소마다 따로라 저장소별로 세면 상한을 넘는다 |
| DECISION16 | 다시 뜬 상대 코디네이터를 알아보는 방법 | 환경과 저장소로 알아본다. 맥의 정책에는 원격 인스턴스 환경 id 와 저장소만 적고, 그 환경에서 온 메시지를 받는다. 다시 떴다는 알림의 새 주소로 저장소 경계 설정을 스스로 바꾼다. 회사 저장소 차단과 비공개 낱말 검사는 그대로다 | 사용자 2026-12-07 | 지금 경계는 상대 코디네이터를 터미널 주소로 등록해, 세션이 다시 뜨면 사람이 설정을 고칠 때까지 인계가 멈춘다. 원격 인스턴스를 쓰는 까닭이 사람 없이 도는 것이다(스펙 DECISION22) |
| DECISION17 | 루프의 교차 송신 | 코디네이터 Claude 세션 안에서 시작한 루프만 보낸다. 원격 인스턴스도 그렇게 시작한다 | 작성자 | 경계 규칙 1 의 뜻을 넓히지 않는다. 지금 맥의 루프도 같은 방식으로 세션 환경을 물려받는다 |
| DECISION18 | 자동 다시 보내기 대상 | 루프가 넘긴 인계만 | 작성자 | 사람이 보낸 인계는 두 맥 스펙 DECISION8 대로 사람이 다시 시도한다 |
| DECISION20 | 장치 대조 | 머신 정책의 상대에 `devices` 칸을 더하고 `match: "environment"` 규칙은 Orca 보낸 쪽의 장치 이름을 이 칸과 대조한다 | 작성자 | Orca 가 적는 장치 이름과 환경 이름이 같다는 근거가 없다. 칸을 따로 두면 실측한 값을 그대로 적는다 |
| DECISION21 | 주소 변경 알림의 방향 | 사람 없는 인스턴스만이 아니라 끝나지 않은 넘김이나 받은 기록이 있는 모든 쪽이 보낸다. 원격 인스턴스 정책도 맥을 환경으로 알아본다 | 작성자 | DECISION16 의 사용자 답을 반대 방향에도 적용한 것이다. 맥 코디네이터의 터미널이 바뀌면 원격 인스턴스의 회신과 되돌림이 끊기는데 원격 인스턴스에는 고칠 사람이 없다 |
| DECISION22 | 인계하려고 닫은 worker 를 되살리지 않는 표시 | 인계 기록의 새 송신 상태 `preparing` 을 `--prepare` 로 먼저 만들고, 되돌리기와 다시 띄우기가 끝나지 않은 인계 기록을 보면 멈춘다 | 작성자 | 범위는 사용자가 PR2 에 넣었다(2026-12-07). 띄우기는 이미 같은 기록(`activeHandoff`)으로 보류하므로 같은 데이터를 쓰면 판정 자리가 하나다. 완료 보고 본문의 글로 판단하면 worker 가 쓰는 문장에 기대게 된다. 기록은 저장소 상태 폴더에 남아 루프가 다시 떠도 유지된다 |
| DECISION19 | 되돌아온 기능을 다시 넘기는 때 | 다시 넘기지 않는다. 받은 기록이 있으면 되돌아온 기능도 `received` 다 | 작성자 | 스펙 DECISION27 과 DECISION42. PR4 부터 되돌아오는 일은 사용자가 가져올 때뿐이다. PR2 에서는 되돌아온 뒤 새로 등록한 띄우기부터 다시 넘겼다 |
| DECISION23 | 자동 인계의 지시서 본문 | 자동 인계 메시지 헤더 `specs` 에 지시서 본문을 base64url 로 인코딩한 JSON 문자열 배열로 넣고, 받는 쪽 `--sync` 가 `.orch/specs/` 에 저장한다. GitHub 이슈 본문에는 넣지 않는다. 본문에 비공개 낱말이 있으면 넘기지 않는다 | 작성자 | 지시서는 git 에 없어 받는 쪽이 읽을 수 없다. 요약 뒤가 아니라 헤더에 두는 까닭은 본문에 `---` 가 있어 요약 구분자와 겹치기 때문이다. PR2 의 "지시서를 읽지 못하면 작은 고침으로 보지 않는다" 는 스펙 DECISION34 의 단계 조건이라 PR4 에서 함께 지운다 |
| DECISION24 | 질문 전달을 받는 자리 | 기존 `--sync` 가 받은편지함을 읽을 때 질문 전달 제목도 골라 `lib/relay.ts` 로 넘긴다. 다시 보내기는 같은 분배 단계의 `relayTick` 이 한다 | 작성자 | 같은 받은편지함, 같은 저장소 인계 잠금, 같은 상대 확인을 쓴다. 따로 읽으면 받은편지함 조회가 틱마다 두 번이 되고, 주소 변경과 질문 다시 보내기가 다른 잠금에서 엇갈린다 |
| DECISION25 | 질문 번호와 되물음 | 질문 번호는 `<받은 인계 번호>-q<순번>` 이고 순번은 잠금 안에서 가장 큰 순번에 1 을 더한다. 되물음과 고친 질문은 같은 번호의 다음 버전(`rev`)이다. 중복은 번호, 버전, 본문 해시로 알아본다 | 작성자 | 인계 번호로 어느 기능인지, 순번으로 몇째 질문인지 양쪽이 같은 값을 본다. 기록 수로 정하면 정리 뒤 번호가 다시 쓰여 새 질문이 중복으로 버려진다. 버전을 두면 되물음이 카드와 기록을 새로 만들지 않는다(스펙 DECISION45) |
| DECISION26 | 맥 카드를 누가 올리나 | 맥의 `--sync` 가 질문을 받을 때 카드를 올리고, 카드를 올린 뒤에 받음을 보낸다 | 작성자 | 맥 코디네이터가 바쁘거나 꺼져 있어도 카드가 보드에 보인다. 받음이 "사용자에게 보이는 자리에 올랐다" 를 뜻해 원격의 다시 보내기 판단이 맞아진다 |
| DECISION27 | 답을 worker 에게 전하는 쪽과 순서 | 잠금 안에서 기록을 `open` 에서 바꾼 쪽만, 잠금을 푼 뒤 전한다. 원격 코디네이터 세션과 worker 세션의 직접 답도 `orch relay close` 로 기록을 먼저 바꾼 뒤에만 적용한다. 질문한 dispatch 가 있으면 원격의 `--sync` 가 `orch worker send` 를 프로세스로 부르고 `REPLIED` 나 `SENT` 일 때만 전한 것으로 적는다. 그 밖에는 코디네이터에게 알려 다시 띄운 worker 에게 전하게 한다 | 작성자 | 원격 세션의 답과 맥의 답이 엇갈려도 worker 가 답을 두 번 받지 않는다(스펙 REQ23). `send-to-worker` 는 함수를 내보내지 않는 스크립트이고 worker 조회가 길어, 인계 잠금 안에서 부르면 같은 잠금을 잡는 띄우기가 막힌다. 끝난 dispatch 에 답만 단 경우도 종료 코드가 0 이라 짧은 출력으로 판단한다 |
| DECISION28 | 질문 전달이 도는 루프 자리 | 분배 단계 맨 앞의 새 `relaySyncTick` 이 분배 설정과 관계없이 `--sync`, `relayTick`, 주소 변경 알림, 장부 다시 만들기를 한다. 열린 질문 기록, 끝나지 않은 장부 줄, 이슈가 열린 받은 기록이 있는 저장소와 분배를 켠 저장소에서 돈다. GitHub 에 연결되지 않는 틱에는 질문 전달 제목만 처리한다 | 작성자 | PR2 의 `distributeTick` 은 분배가 꺼졌거나 설정이 틀리면 `--sync` 전에 끝난다. 사람이 직접 넘긴 기능의 질문도 맥이 받아야 하고, 질문 전달은 GitHub 조회가 필요 없다. 걸린 일이 없는 저장소의 두 맥 동작은 바꾸지 않는다 |
| DECISION29 | 사람 없는 원격 인스턴스의 밤사이 기록 | 쓰지 않는다. 기록 명령은 거절하고 아침 처리, 훅, 루프 알림, doctor 줄도 돌지 않는다. 물을 것은 바로 질문 전달로 맥에 보낸다 | 사용자 2026-12-12 | 원격 보드의 카드는 사용자가 보지 않는다(스펙 REQ22). 원격 코디네이터는 사용자 결정을 대신 정하지 않아 남는 것은 처리한 알림과 막힘뿐이다. 맥 보드로 요약을 보내는 안은 스펙에 없는 메시지 종류를 늘린다. 스펙 DECISION49 에 같은 결정을 적었다 |
| DECISION30 | 가져오기 요청의 처리 | 원격의 `--sync` 가 PR3 의 되돌림 순서를 바로 부른다. 코디네이터가 직접 부르는 `--return` 은 처리하지 못한 가져오기 요청이 있을 때만 허용한다 | 작성자 | 사용자가 맥에서 이미 정한 일이라 원격에서 판단할 것이 없다. 스펙 REQ24 의 "원격이 스스로 되돌리는 일은 없다" 를 명령 단에서 지킨다. 실패 뒤 이어 가기는 PR3 처럼 같은 순서를 다시 부른다 |
| DECISION31 | 보내기 전 본문 검사 | 비공개 낱말 검사만 한다. 인계 요약 검사(`summaryProblem`)는 쓰지 않는다 | 작성자 | 결정 블록과 확인 요약에는 백틱, 경로, 링크가 들어가 요약 검사에 늘 걸린다. 스펙 REQ21 이 정한 검사는 비공개 낱말뿐이고 경계 래퍼의 검사는 그대로 돈다 |
| DECISION32 | 원격 보드의 기다림 표시 | 보드 항목의 첫 미완료 단계를 `wait` 조건으로 바꾸고 답을 받으면 원래 상태로 돌린다 | 작성자 | 보드에 이미 있는 기다림 표시를 써 새 칸을 만들지 않는다. 원래 상태를 기록에 남겨 되돌릴 때 사람이 바꾼 값을 덮지 않는다 |
| DECISION33 | 맥의 답이 받음 회신을 못 받을 때 | 30분 뒤 한 번 다시 보내고, 그 뒤 30분에도 없으면 맥 코디네이터에게 한 번 알린다 | 작성자 | 스펙 DECISION45 의 "답도 같은 방식" 을 따른다. 맥에는 사람이 있으므로 보드 표시 대신 알림으로 둔다 |
| DECISION34 | 다시 띄운 worker 가 같은 결정을 다시 물을 때 | 같은 항목에 본문 해시가 같은 열린 질문이 있으면 새 번호를 만들지 않고 그 기록의 worker 만 바꾼다. 다시 띄우는 지시서의 재개 절에 열린 질문 번호를 적는다 | 작성자 | 스펙 REQ20 은 끊긴 worker 의 질문이 열린 채 남고 맥의 카드와 질문은 하나라고 정했다. 해시가 다르면 다른 질문일 수 있어 새 번호로 둔다 |
| DECISION35 | 화면 시안과 이 머신 경로가 든 질문 | `relay ask` 가 거절하고, 코디네이터가 시안을 작업 브랜치에 push 해 GitHub 주소로 바꿔 보낸다 | 작성자 | 맥 코디네이터는 원격 파일을 읽지 못한다(스펙 REQ11). 작업 브랜치 push 는 스펙 DECISION44 가 확인 요청에 이미 쓰는 길이다 |
| DECISION36 | 가져오기 실패의 이어 가기 | 같은 실패 이유는 한 번만 알리고, 커밋이나 push 실패와 독립 검증 기록을 보내지 못한 실패만 다음 `--sync` 가 이어 간다. 진행 중 변경이 비공개 낱말에 걸리면 원격 코디네이터가 고친 뒤 `--return` 으로 이어 간다 | 작성자 | 비공개 낱말 실패는 글을 고치기 전에는 다시 해도 같아, 틱마다 실패 알림만 쌓인다 |
| DECISION37 | 원격 보드의 결정 필요 표시 | 전한 worker 질문은 기존 닫은 질문 기록에 `relayed <번호>` 로 적고, 보드에는 단계의 기다림 표시만 둔다 | 작성자 | 수락 답만으로는 답한 것으로 세지 않아 원격 보드가 그 질문을 계속 결정 필요로 보인다. 스펙 REQ22 는 기다림 표시만 보이라고 정했다. 닫은 질문 기록은 이미 다른 맥 질문에 쓰는 장치다 |
