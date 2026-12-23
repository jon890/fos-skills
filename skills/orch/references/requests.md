# 메인 코디네이터와 요청

저장소마다 메인 코디네이터 하나가 worker 띄우기, 지시, 머지, 정리, 보드 쓰기를 맡는다. 다른 세션은 그 메인에게 요청만 보낸다([ADR-035](../../../docs/adr/035-orch-main-coordinator.md)).
메인 판정과 넘겨받기는 `scripts/loop/lifecycle.ts` 와 `scripts/loop/takeover.ts`, 쓰기 제한은 `scripts/lib/coordinator/main-guard.ts`, 요청 명령은 `scripts/request/orch-request.ts` 의 파일 맨 위 설명이 소유한다.

## 메인 확인

요청을 보내기 전에 `orch request receiver --to <대상> --repo <송신 저장소> --json` 으로 받는 메인을 조회할 수 있다. 전송과 같은 기준으로 위임 메인을 찾으며, 조회는 요청 기록이나 보드 항목을 만들거나 Orca 메시지를 보내지 않는다. [출력 형식](../../../docs/data-schema.md#받는-메인-조회-결과)을 참고한다.

`orch status` 의 `MAIN <Run> terminal=<터미널>` 이 그 저장소의 메인이다. `MAIN-NONE` 이면 메인이 없다.
계정 전환처럼 터미널 식별값이 바뀌면 등록된 Run 이 옛 터미널을 가리켜 메인이 사라진다. 이때 `MAIN-NONE stale=<Run>` 뒤의 `MAIN-REBIND` 에 복구 명령이 나온다. 이 세션이 메인을 맡을 것이면 명령을 실행한다. Orca 에 Run 이 남아 있으면 다시 묶고, 사라졌으면 새 Run 을 만든 뒤 루프를 시작한다.

`TERMINAL-HANDLE-MISMATCH` 가 나오면 이 세션의 pane 으로 확인한 핸들로만 `ORCA_TERMINAL_HANDLE` 을 고친다. 핸들을 확인할 수 없거나 그 터미널이 다른 Run 을 맡고 있으면 `run-use` 전에 사람에게 확인한다.
`no_active_sender_terminal` 이나 `consumer_fenced` 는 이 저장소의 살아 있는 터미널이 하나일 때 orch 가 그 핸들로 한 번만 다시 시도한다. `run-use` 는 코디네이터 자리가 비었거나 옛 핸들이 죽었고, 고른 터미널이 다른 Run 에 묶여 있지 않을 때만 한다. Run 을 지정하지 않은 호출은 이 저장소 루프에 등록된 Run 이거나 옛 핸들이 코디네이터였던 Run 만 묶는다. 둘 다 아니면 핸들만 바꾼다. 그 터미널의 현재 Run, dispatch, worker 를 확인하지 못하면 묶지 않는다. 터미널이 여럿이거나 그 터미널이 이미 Run 을 맡고 있으면 자동으로 묶지 않고 사람이 확인한다.
메인은 루프에 등록된 Run 가운데 코디네이터 터미널에서 에이전트가 실행 중인 첫 Run 이다. 셸만 남은 터미널은 메인이 아니다.

## 쓰기 명령이 막힐 때

`NOT-MAIN main=<Run> caller=<Run> …` 이면 대상 저장소의 메인이 아닌 Run 에서 쓰기 명령을 불렀다. 함께 나온 `orch request send --to <저장소>` 로 일을 맡긴다. `--run` 에 메인 Run 을 써도 실제 호출 Run 은 바뀌지 않는다.
조회 명령과 dry-run, Run 에 묶이지 않은 사람의 셸, `/board` 화면은 그대로 쓴다. Orca 조회가 실패해도 `ORCA_TERMINAL_HANDLE` 이 없는 사람 셸은 막지 않는다.

직접 처리해야 할 이유가 있으면 쓰기 명령에 `--not-main "<이유>"` 를 붙인다. 빈 이유는 거절한다. 이미 허용된 메인이나 Run 없는 셸의 호출은 이 옵션이 있어도 우회 기록과 알림을 만들지 않는다. 이유는 대상 저장소의 띄우기 기록 아래에 남고 메인에게 알림이 간다. 알림이나 기록이 실패하면 실제 쓰기를 하지 않는다. 우회 전용 기록은 `scripts/lib/coordinator/main-guard.ts`, worker 기록의 표지와 이유는 `scripts/lib/launch/launched.ts` 가 소유한다. 저장 필드는 [데이터 스키마](../../../docs/data-schema.md)를 따른다.

이 기능 전에 띄운 worker 와, 대상 저장소에 메인이 없을 때 띄운 worker 는 원래 Run 이 지시·머지·정리까지 맡는다. 예외는 해당 worker 에만 적용한다. 그 Run 의 `cleanup sweep --apply --run <원래 Run>` 은 해당 worker 워크트리를 치우고 저장소 전체 정리 단계는 건너뛴다. 이때 `--run` 을 생략하면 실제 호출 Run 을 쓴다.
`orch doctor` 의 `NON-MAIN-RUN` 은 메인이 아닌 등록 Run, `FOREIGN-WORKER` 는 다른 Run 이나 다른 저장소에서 띄워 아직 기록이 남은 worker 다. 나온 worktree·spec 과 원래 Run 을 확인한다.

## `orch loop start` 가 막을 때

| 줄 | 뜻과 할 일 |
| --- | --- |
| `MAIN-EXISTS <Run> terminal=<터미널>` | 다른 세션이 메인이다. 그 저장소의 일은 아래 「요청 보내기」 로 맡긴다 |
| `TAKEOVER-CONFIRM <Run> …` | `--take-over` 만 줬다. 메인 Run 이 살아 있다는 것과 넘기면 그 Run 이 루프에서 빠진다는 것을 사용자에게 묻고, 답을 `--confirmed "<사용자 답>"` 으로 준다. 코디네이터가 대신 답하지 않는다 |
| `MAIN-UNKNOWN <이유>` | Orca 조회가 실패했다. 넘겨받지 않았다. Orca 가 응답하면 다시 부른다 |
| `TAKEOVER-BUSY` | 다른 세션이 넘겨받는 중이다. 끝난 뒤 다시 부른다 |
| `TAKEOVER-FAIL stop`, `TAKEOVER-FAIL start` | 안내 줄을 따른다. `start` 면 이 Run 이 이미 메인이라 같은 명령을 다시 부른다 |
| `LOOP-START-UNBOUND <Run>` | 이 터미널이 Run 에 묶이지 않았다. 다음 `LOOP-REBIND` 줄의 명령을 따른다. Orca 에 Run 이 남아 있으면 `run-use` 로 묶고 다시 시작한다. Run 이 사라졌으면 `run-create` 뒤 `orch loop start` 를 실행한다. 조회 실패는 `RUN-LOOKUP-UNKNOWN` 으로 알린다 |
| `LOOP-REPLACE-HELD <옛 터미널> …` | 앞 코디네이터가 일하고 있다. `LOOP-REBIND` 명령으로 Run 을 앞 터미널에 되돌린다 |
| `LOOP-START-FENCED <Run> <묶인 Run>` | 이 터미널은 다른 Run 에 묶여 있다. 시작할 Run 의 코디네이터 세션에서 실행한다 |
| `LOOP-START-FENCED <Run> <묶인 Run 또는 unknown> loop` | 도는 루프가 다른 Run 에 묶여 있다. 그 루프가 맡은 Run 이 모두 빠진 뒤 다시 실행한다 |
| `LOOP-START-OTHER-COORDINATOR <Run> …` | Run 이 다른 코디네이터 터미널에 묶여 있어요. 이 세션이 맡을 Run 이면 안내에 나온 `orca orchestration run-use` 로 묶고 다시 시작해요 |
| `LOOP-START-OTHER-REPO <Run> …` | Orca 에 등록된 다른 저장소의 루프가 이미 이 Run 을 맡고 있어요. 이 저장소에서 쓸 Run 을 `orca orchestration run-create` 로 만들고 다시 시작해요 |

메인이 없으면 Run 에 묶인 터미널의 `loop start` 가 스스로 넘겨받는다. 앞 Run 이 남았으면 `MAIN-TAKEN <Run> from=<앞 Run>` 을 내고, 그 Run 에 묶인 터미널이면 그대로 메인이 된다. 따로 할 일은 없다.
`WORKER-NOT-MOVED` 줄의 worker 는 앞 Run 에 남았다. `orch status` 와 루프 알림의 `OLD-RUN-WORKER` 줄에서 옛 Run, dispatch, 워크트리, 마지막 보고를 확인한다. 보고 전문은 `orca orchestration inbox --terminal run:<옛 Run> --full` 로 읽는다.
작업 중이면 그 worker 가 쉰 뒤 `orch loop start --take-over` 로 다시 옮긴다. `WORKER-MOVE-FAIL` 은 줄의 이어받기 파일로 `orch worker adopt` 를 쓴다.
`REQUEST-OPEN` 줄은 앞 메인이 받아 두고 끝내지 않은 요청이다. 아래 「요청 받기」 대로 이어 맡는다.

## 요청 보내기

다른 저장소나 같은 저장소의 메인에게 맡길 일은 worker 를 직접 띄우지 않고 요청한다.

```bash
orch request send --to <저장소 경로 또는 이름> --title "<제목>" --body-file <본문 파일>
```

`--to` 가 있는 경로면 그 경로를 쓴다. 경로가 아니거나 없으면 이름이다. 보낸 저장소 주 체크아웃의 부모 아래 같은 이름 폴더와, Orca 에 등록된 같은 이름의 경로를 찾는다. 그 폴더 자신이 git 작업 트리 루트일 때만 후보로 센다. 다른 저장소 안의 일반 폴더는 바깥 저장소로 풀지 않는다. 실경로가 하나면 그 경로로 보내고, 없거나 둘 이상이면 보내지 않고 후보와 함께 종료 코드 2 로 끝난다. 슬래시가 있는 없는 경로도 마지막 폴더 이름으로 찾으므로, 지운 경로나 잘못 쓴 경로는 그 이름의 다른 저장소로 갈 수 있다.

Run 없는 세션(홈 폴더 세션처럼 Run 에 묶이지 않은 세션)도 `--run` 없이 그대로 보낸다. 답 알림을 받을 Run 이 없으므로 `REQUEST-SENT` 줄 뒤에 안내가 나오고, 답은 받는 저장소의 요청 목록에서 확인한다: `orch request list --repo <받는 저장소>` 로 상태를, `orch request get --repo <받는 저장소> --id <번호> --json` 으로 본문, 상태, 이유를 본다. 이 조회는 Run 에 묶이지 않은 세션도 쓸 수 있다. 30분 답 없음 알림(`REQUEST-NO-ACK`)도 이 세션에는 가지 않는다. 답 알림을 받으려면 Run 을 만들고 `orch loop start --run <만든 Run>` 으로 이 저장소 루프에 묶은 뒤 `--run <만든 Run>` 을 붙여 보낸다.

`REQUEST-SENT R<n> …` 이면 보냈다. 보내기, 답, `list` 의 출력 줄 끝에는 사람이 읽는 이름 `REQ<n> 「<제목>」` 이 붙는다. `REQUEST-SEND-UNCONFIRMED R<n>` 이면 알림이 시간 초과됐거나 영수증에 메시지 id 가 없다. 기록은 `delivery_state` pending 으로 남고 받는 저장소 루프가 다음 틱에 다시 확인한다. 보드는 확인된 뒤에 만든다. Orca 가 거절하면 `REQUEST-SEND-FAIL` 이고 그 기록은 지운다. 번호는 다시 쓰지 않는다. 종료 코드는 둘 다 1 이다. 번호 인자는 `46` 과 `R46` 을 같게 받는다. 줄 머리의 `R<n>` 과 기록 파일 `state/requests/R<n>.json`, 보드 id `req-<저장소>-<n>` 은 그대로다. 두 저장소가 같은 보드 파일을 쓸 때는 받는 쪽 항목 하나가 생긴다. 다른 보드를 쓰면 보낸 쪽에도 기다리는 항목이 생긴다. `BOARD-FAIL` 이면 보드 쓰기가 막혔다. 요청 메시지는 이미 갔다.

보드에 저장하는 제목은 요청 제목 그대로다. 보드 창은 앞에 `[<보낸 저장소> 요청]`(보낸 쪽 항목은 `[<받는 저장소> 에 보낸 요청]`)을 붙이고, 항목 이름은 `REQ46 「<제목>」` 으로 그린다. 같은 저장소 안의 요청은 앞 표시가 없다.
알림 제목은 `새 요청 · <보낸 저장소> 가 보냄 · REQ46 「<제목>」` 꼴이고, 답은 `요청 받음 · <받은 저장소> 가 받음 · REQ46 「<제목>」` 처럼 같은 이름을 쓴다. 알림 본문도 그 이름을 쓴다.
답(받음, 보류, 거절, 완료, 실패)은 Orca 메시지로 온다. 받음·보류·거절 답이 30분(`pipeline.request_ack_sec`) 없으면 `REQUEST-NO-ACK` 가 한 번 온다. 다시 보낼지는 보낸 쪽이 정한다.
답이나 결과를 기다리지 않고 알리기만 할 때는 `--notice` 를 붙인다(사용자 결정 2026-12-11). 받는 메인을 찾는 단계와 실패 줄은 같다. 번호, 요청 기록, 양쪽 보드 항목을 만들지 않고 메시지만 보내므로 답 없음 알림(`REQUEST-NO-ACK`)도 오지 않는다. 성공하면 `REQUEST-NOTICE-SENT repo=<받는 저장소> main=<Run> 「<제목>」` 이다. 알림 제목은 `알림 · <보낸 저장소> 가 보냄 · 「<제목>」` 꼴이고 받는 메인은 답하지 않는다. 기록이 없어 루프가 다시 보내지 않으므로, `REQUEST-SEND-FAIL` 이나 `REQUEST-SEND-UNCONFIRMED`(종료 코드 1)이면 다시 보낼지 보낸 쪽이 정한다. 연동 전송(`--json`)에는 쓰지 않는다.
### 받을 메인 세션이 없을 때

`REQUEST-NO-MAIN` 은 받을 메인이 없어 아직 보내지 않았다는 뜻이다(종료 코드 3). 다른 저장소에 열 수 있으면 `MAIN-OPEN-ASK` 와 `MAIN-OPEN-WITH` 가 함께 나온다.

1. 사용자에게 받는 저장소, 제목, 요청인지 알림인지, 열 에이전트를 알려 주고 열어도 되는지 묻는다. 에이전트가 `?` 면 Claude 나 Codex 중 어느 쪽인지도 묻는다.
2. 사용자가 승인하면 `MAIN-OPEN-WITH` 명령의 빈 `--open-main` 값에 답을 적어 백그라운드에서 부른다. 에이전트를 고르거나 바꾸면 `--agent claude` 또는 `--agent codex` 를, 모델을 고르면 `--model <이름>` 을 적는다. `--body-file` 은 보낼 때 다시 읽으므로 보내기가 끝날 때까지 파일을 보관하고 내용을 유지한다.
3. `MAIN-OPEN-WAIT` 가 나오면 그 세션이 메인이 되기를 최대 5분 기다린다. `MAIN-OPEN-TIMEOUT` 뒤의 명령으로 다시 보내면 살아 있는 탭을 이어서 기다린다. 다른 에이전트나 모델을 고른 상태에서 `MAIN-OPEN-OTHER` 가 나오면 남은 탭을 닫고 다시 보낸다.
4. `MAIN-OPEN-UNKNOWN` 에 탭 확인과 승인 명령이 나오면 먼저 앞서 연 탭이 있는지 확인한다. 탭이 있으면 그 세션을 메인으로 시작한다. 다시 열어도 된다는 답을 받았으면 표시된 `--after-unknown` 값을 함께 준다.

사용자가 답할 수 없으면 열지 않는다. 사람이 없는 원격 인스턴스는 결정을 일을 넘긴 세션에 돌려보낸다. worker 는 자기 코디네이터에게 알린다. `MAIN-OPEN-UNREGISTERED` 가 나오면 받는 저장소를 Orca 에 등록한 뒤 다시 보낸다.

일이 끝나도 메인 세션은 열려 있다. 탭을 닫기 전에 보드의 "세션 끝내기" 로 남은 일을 확인하고 자동 처리를 끈다. 탭만 닫고 루프가 살아 있으면 그 Run 의 메일함으로 요청이 계속 간다.
세션을 다시 열면 코디네이터 터미널이 바뀌지만 Run 의 코디네이터 터미널은 `run-use` 로 다시 묶기 전까지 옛 터미널이다. 그래도 그 저장소 루프가 살아 있고 그 Run 이 루프에 등록돼 있으면, 받는 메인 찾기와 답 알림은 그 Run 을 쓴다. 알림은 Run 메일함에 남고, 다시 묶은 세션이 읽는다. 루프도 죽어 답을 보낼 곳이 없으면 답 명령이 알림을 건너뛰고 `REQUEST-NOTIFY-SKIP R<n> <이유>` 를 낸다. 이유 끝에 보낸 쪽 세션에서 칠 송신 쪽 조회 `orch request get --to <받는 저장소> --repo <보낸 저장소> --run <보낸 Run> --id <번호>` 가 붙는다. 받는 쪽 조회(`--repo <받는 저장소> --id`)는 받는 메인만 쓸 수 있어서다. 사용자에게 그 명령을 전한다.

### 여러 저장소를 맡는 메인

한 메인 세션이 같은 묶음의 여러 저장소를 모두 맡을 수 있다(사용자 결정 2026-12-11). 메인이 도는 저장소의 설정 `pipeline.main_repos` 에 맡을 저장소 경로를 적는다. 상대경로는 그 설정을 가진 저장소의 주 체크아웃 기준이다. 설정 변경은 코디네이터가 한다.

```bash
orch config set pipeline.main_repos '["../web", "../api"]' --json
```

받는 저장소에 메인이 없으면 `orch request send` 는 보낸 저장소와 Orca 에 등록된 저장소의 설정에서 그 저장소를 맡은 메인을 찾아 보낸다. 출력은 `REQUEST-SENT R<n> repo=<받는 저장소> main=<Run> via=<맡은 메인의 저장소> …` 다. 요청 기록과 번호는 받는 저장소에 남고, 맡은 메인은 알림 글의 명령(`--repo <받는 저장소>`)으로 답한다. 범위 변경 답(`answer-scope`, `mark-scope-applied`)도 맡은 메인이 한다. 맡은 메인의 루프는 자기 메인이 없는 맡은 저장소의 요청도 다시 보내고 답 없음(`REQUEST-NO-ACK`)을 알린다. 받는 저장소 자신의 메인이 있으면 그 메인이 먼저다.

## 연동에서 보내고 조회하기

```bash
orch request send --to <대상> --repo <원본> [--run <송신 Run>] --title <제목> --body-file <파일> --delivery-id <ID> --json
orch request get --to <대상> --repo <원본> [--run <최초 송신 Run>] (--id <번호> | --delivery-id <ID>) [--after-version <버전>] --json
orch request get --repo <대상> --id <번호> --json
```

승인한 전송마다 ID를 보존한다. 받는 저장소 안에서 원본 저장소, 송신 Run, ID가 같은 전송은 동시에 보내도 기존 번호를 돌려준다. `--run`을 생략하면 호출한 셸의 Run과 상관없이 `from.run`을 null로 기록한다. 보낸 저장소와 받는 저장소가 같으면 보드 항목 하나를 만든다. 받는 메인의 Run을 명시해 보내면 `REQUEST-SELF`를 받는다. 저장소 경로는 주 체크아웃으로 맞춘다. 제목은 공백을 한 칸으로 모으고, 본문은 줄바꿈을 통일하고 양끝 공백을 뺀다. 비교한 제목이나 본문이 다르면 `REQUEST-DELIVERY-CONFLICT`를 돌려준다. 이미 기록한 전송은 대상 메인이 바뀌거나 종료돼도 같은 번호로 찾을 수 있다.

송신 쪽 조회와 범위 제안은 최초 전송의 원본 저장소와 Run을 그대로 쓴다. 최초 전송에서 `--run`을 생략했다면 조회와 제안에서도 생략한다. 요청 번호로 조회할 때도 이 규칙을 적용한다. Run 없이 보낸 요청은 답 알림 없이 상태와 범위 변경 결과를 기록하므로 송신 쪽 조회로 확인한다. 받는 메인은 `title`, 최초 `body`, 계획에 반영한 `applied_scope_version`을 함께 받는다. 송신 Run이 끝난 뒤에도 송신 쪽 조회가 가능하다. 세션 시작은 `REQUEST-NO-MAIN`에만 이어서 시도한다.

| 응답 | 뜻 |
| --- | --- |
| `id`, `delivery_id` | 받는 저장소의 요청 번호와 전송 ID. 옛 요청의 전송 ID는 null |
| `state`, `reason` | `sent`, `accepted`, `held`, `rejected`, `done`, `failed` 중 현재 상태와 이유 |
| `response_version`, `changed` | 생성 시 버전은 1이고 상태, 이유, 전달, 보드, 범위 또는 결과가 바뀌면 오른다. 생성, 전달, 보드 반영마다 오르므로 첫 응답이 3일 수 있다. 값은 이전에 받은 값보다 큰지로만 비교한다. 전체 응답에는 `changed: true`가 붙는다 |
| `delivery_state`, `board` | 메인 알림이 확인되거나 메인이 답했으면 `delivered`, 아직이면 `pending`. `board.to`와 `board.from`은 항목 ID이며, 같은 보드를 쓰면 `from`은 null이다. `board.pending`은 반영을 기다리는 쪽의 목록이다 |
| `result` | `merged_prs`에 머지된 PR 주소, `deployment`에 `success`, `not_required`, `unknown` 중 하나, `summary`에 결과 요약 또는 null을 담는다. 기록된 결과가 없으면 `result`가 null이다 |
| `scope_version`, `scope_body`, `scope_proposals` | 현재 범위 버전과 본문, 변경 제안 목록이다. 처음에는 1, 최초 본문, 빈 목록이다. 제안마다 `proposal_id`, 기준 `scope_version`, 새 범위 `body`, `decision`(`pending`, `accepted`, `rejected`), `reason`을 담는다 |

`--after-version`이 현재 버전과 같으면 `id`, `response_version`, `changed: false`만 받는다. 현재 버전보다 높으면 `REQUEST-VERSION-MISMATCH`가 온다. 없는 번호나 송신 연결 불일치는 `REQUEST-UNKNOWN`이다.

표준 출력에는 JSON 객체 하나를 쓴다. 경고와 진단은 표준 오류로 받는다. 성공은 0, 전송이나 조회 실패는 1, 잘못된 인자는 2, 요청 없음이나 메인 부재 또는 상태 충돌은 3이다. `done`, `fail` 에 지식 점검이 빠지면 4다. 오류 객체에는 `code`, `reason`과 해당 요청이 이미 있을 때 `id`가 들어간다.

원본을 기록한 뒤 Orca가 알림을 거절하면 `REQUEST-SEND-FAIL`에 번호가 들어간다. 시간 초과나 영수증 id가 없으면 `REQUEST-SEND-UNCONFIRMED`다. 두 경우 모두 기록은 남고, 그 번호나 전송 ID로 다시 조회한다. 알림 실패 뒤 같은 ID로 다시 보내면 기존 번호만 돌아오고, `delivery_state`는 대상 루프가 알림을 다시 보낼 때까지 `pending`이다. 보드 쓰기만 실패하면 응답은 성공이고 `board.pending`에 남는다. 대상 루프가 보드와 미발송 알림을 다시 처리한다. 답의 알림이 실패해도 메인의 답은 기록되며, 답 명령에 `REQUEST-NOTIFY-PENDING`이 표시된다. 알림은 조회 신호로 쓰고 최신 응답 버전을 확인한다.

## 승인한 범위 변경 전달하기

- 송신 쪽은 `orch request propose-scope <번호> --to <대상> --repo <원본> [--run <최초 Run>] --proposal-id <ID> --scope-version <버전> --body-file <파일> --json`으로 사용자가 승인한 새 범위 전체를 보낸다. 같은 ID, 버전, 본문이면 같은 제안이 돌아온다.
- 받는 메인은 `orch request answer-scope <번호> --repo <대상> --proposal-id <ID> --decision <accept|reject> --reason <이유> --json`으로 답한다. 수락하면 현재 본문과 버전이 바뀌고 같은 버전의 다른 대기 제안은 이유와 함께 반려된다.
- 받는 메인은 계획과 남은 단계에 새 범위를 적용한 뒤 `orch request mark-scope-applied <번호> --repo <대상> --scope-version <버전>`을 부른다. 그 전까지 완료와 보드 닫기를 보류한다. 세 범위 명령 모두 전체 JSON 응답을 돌려준다.

## 요청 받기

`REQUEST` 메시지를 받으면 본문을 읽고 받음, 보류, 거절 가운데 하나를 바로 보낸다. 거절과 보류는 이유를 붙인다. 이 저장소의 사용자 결정과 다른 요청이면 사용자에게 먼저 묻는다.

```bash
orch request accept <n>
orch request hold <n> --reason "<이유>"
orch request reject <n> --reason "<이유>"
```

받은 일로 worker 를 띄울 때는 보드 항목을 확인하고, 메시지의 id 를 지시서 프론트매터의 `board.id` 에 둔다. 새 요청은 `req-<받는 저장소 이름>-<n>` 을 쓰고 기존 요청은 기록된 id 를 쓴다. worker 가 그 요청 항목에 붙고, 머지 뒤 마무리가 [보드 종료 조건](cleanup.md#마지막-pr-판정)을 만족하면 orch 가 완료를 보낸다. 조건을 만족하지 못하면 `REQUEST-OPEN` 줄을 확인한다.
요청을 보내거나 받는 시점에는 양쪽 항목에 요청 기록만 남긴다. 받는 쪽 항목에 아직 단계가 없으면 첫 구현 worker 가 붙을 때 지시서와 저장소 설정에 맞는 단계를 더한다. PR 없이 보고로 끝나는 지시서면 보고 단계가 생긴다.
PR 없는 일, 메인이 직접 처리한 일, 마무리가 실패한 일은 직접 끝낸다.
요청으로 올린 기능 항목에 GitHub 이슈가 생기면 요청 기록에 `issue` 가 적힌다. 요청 알림 글에는 `이슈: <주소>` 줄이, `orch request get` 의 응답에는 `issue` 칸이 보이고, 보낸 쪽은 다음 답에서 받는다. 이슈에는 요청 제목, 본문, 보낸 저장소를 적지 않는다.

```bash
orch request done <n> [--reason "<이유>"] (--knowledge <후보 id>[,<후보 id>] | --no-knowledge "<이유>")
orch request fail <n> --reason "<이유>" (--knowledge <후보 id>[,<후보 id>] | --no-knowledge "<이유>")
```

사람이 `done`, `fail` 로 닫을 때는 지식 점검을 함께 적는다. 이 일에서 적은 지식 후보 id 를 `--knowledge` 로 주거나, 적을 것이 없으면 `--no-knowledge` 로 이유를 준다.
그 요청 보드 항목의 worker 가 일하던 기간에 적은 후보가 있으면 옵션 없이도 닫힌다.
셋 다 없으면 기록과 보드를 바꾸지 않고 `REQUEST-KNOWLEDGE-REQUIRED R<n>` 과 고치는 방법 줄을 내고 종료 코드 4 로 끝난다.
없는 후보나 뺀 후보 id 는 `REQUEST-KNOWLEDGE-UNKNOWN R<n> <id>` 와 종료 코드 2 다. 두 옵션을 함께 주거나 값이 비어도 사용 오류 2 다.
후보 줄이 있는데 `--no-knowledge` 도 주면 이유는 쓰지 않고 `REQUEST-KNOWLEDGE-WARN` 경고 줄만 낸다.
닫으면 결과 요약 끝에 `지식 후보:` 절이 고정된다. 줄은 `<주제>: <사실> (<후보 id>)` 이고 보류 후보는 끝에 `(출처 없음)` 이 붙는다. 닫은 뒤 후보를 바꿔도 절은 그대로다.
머지 뒤 마무리와 루프의 자동 완료는 막지 않고, 고를 후보가 없으면 `지식 후보 기록 없음` 을 적는다.
`accept`, `hold`, `reject` 와 지식 묶음 요청(전송 ID `knowledge-<묶음 키>-<버전 또는 chat>`)은 점검하지 않는다.

전송 ID가 있는 요청의 직접 완료는 `done <번호> --scope-version <버전> --result-file <JSON>`을 쓴다. 위 표의 결과 객체를 파일에 담고 PR이 없으면 요약을 쓴다. PR이 있으면 마무리가 기록한 머지와 배포 결과를 사용한다. 마무리를 거치지 않은 PR(worker 없이 직접 머지한 PR)은 명령이 GitHub에서 머지 여부를 조회해 근거로 남긴다. 그 PR의 배포 결과는 직접 확인해 `deployment`에 적고, `success`면 `summary`에 확인한 근거를 적는다. `fail <번호> --reason <이유>`에는 확인한 범위 버전과 결과 파일을 각각 붙일 수 있다. 배포 성공을 확인할 수 없으면 `unknown`을 쓴다. 결과 칸이 틀리면 사용 오류(`REQUEST-USAGE`)에 틀린 칸 이름과 허용 값을 적는다. `deployment` 는 `success`, `not_required`, `unknown` 이고 `merged_prs` 는 PR URL 이다. 두 명령에서 `--json`을 주면 전체 JSON 응답을 받는다.

전송 ID가 있는 요청의 `done`에서 `--scope-version`을 빼면 사용 오류(`REQUEST-USAGE`, 종료 코드 2)다. 완료 조건을 충족하지 못하면 종료 코드 3과 아래 코드를 받는다.

| 코드 | 뜻과 할 일 |
| --- | --- |
| `REQUEST-SCOPE-VERSION-MISMATCH` | 준 범위 버전이 현재 범위 버전과 다르다. 그 사이 새 범위를 수락했다. `get`으로 `scope_version`을 다시 확인한다 |
| `REQUEST-SCOPE-NOT-APPLIED` | 현재 범위를 계획에 반영했다고 아직 표시하지 않았다. 반영한 뒤 `mark-scope-applied`를 부르고 다시 끝낸다 |
| `REQUEST-WORK-REMAINING` | 보드를 읽지 못했거나 연결된 PR, 작업자, 단계, 후속 작업을 확인한 뒤에도 완료를 확정할 수 없다. 요청 번호 뒤에 이유가 나온다 |
| `REQUEST-RESULT-REQUIRED` | `done`에 결과가 없거나, 결과에 머지된 PR도 요약도 없다 |
| `REQUEST-RESULT-UNCONFIRMED` | 결과의 PR 목록이나 배포 상태가 기록한 근거와 다르다. 머지되지 않은 PR을 적었으면 `REQUEST-PR-NOT-MERGED`, 다른 저장소의 PR을 적었으면 `REQUEST-PR-OTHER-REPO`가 stderr에 함께 나온다. 다른 저장소의 PR은 `summary`에 적는다. `done`에서는 배포가 `unknown`이거나, 배포가 필요한 저장소에서 PR이 있는데 배포가 `success`가 아니어도 이 코드다. 확인하지 못했으면 `fail`로 결과와 이유를 남긴다 |

PR의 머지 여부를 조회하지 못하면 `REQUEST-PR-LOOKUP-FAIL`과 종료 코드 1을 받고 요청은 그대로다. 같은 명령을 다시 부르고, 오류가 origin 주소를 가리키면 주소부터 고친다.

`finish-pr`은 중간 PR부터 머지 근거를 기록한다. 마지막 PR을 마무리할 때 남은 단계와 배포, 범위 적용을 함께 확인한다. 필요한 배포가 미확인이거나 최신 범위의 적용이 남았으면 이를 확인한 뒤 마무리를 다시 실행한다. 최종 완료를 처리하는 중에 범위를 수락하거나 별도로 끝내려 하면 `REQUEST-FINISHING`을 받는다. 마무리가 끝난 뒤 요청 상태를 다시 조회한다.

### 공개 지식 요청

전송 ID 가 `knowledge-public-<묶음 키>-<버전 또는 chat>` 인 요청은 fos-skills 메인의 상주 루프가 맡는다. 보드 카드와 `REQUEST` 알림이 없고, 코디네이터가 `accept`, `done` 을 직접 부르지 않는다. 흐름의 원본은 [공개 지식 저장소 설계](../../../docs/features/knowledge-public-repo/design.md) 다.

| 줄 | 할 일 |
| --- | --- |
| `KNOWLEDGE-PUBLIC-HOLD R<n> <이유>` | 설정 `knowledge.public_sources` 가 없거나, 요청 본문의 공개 자료나 보낸 쪽 고정본을 읽지 못했다. 설정은 사용자에게 확인받은 뒤 둔다 |
| `KNOWLEDGE-PUBLIC-HOLD <묶음> 공개 검사: <사유>` | 원고가 공개 검사에 걸렸다. 사유의 후보를 `--exclude` 로 빼거나 `--edit` 로 고친다 |
| `KNOWLEDGE-PUBLIC-REJECT R<n> <이유>` | 허용하지 않은 송신 저장소이거나 고정본과 다르다. 거절로 답했다 |
| `KNOWLEDGE-PUBLIC-REVIEW <묶음> v<버전> ...` | 원고를 읽고 공식 링크나 공개 화면에서 값이 없음을 확인한 뒤 `orch knowledge public --bundle <묶음> --version <버전> --confirm "<확인 근거>"` 를 남긴다. 뺄 후보는 `--exclude <후보 id> --reason`, 고칠 본문은 `--edit <문서 경로> --file <본문 파일>` 이다 |
| `KNOWLEDGE-PUBLIC-CARD <카드 id> ...` | 승인 카드가 올라갔다. 사용자가 승인하면 루프가 PR 하나로 올린다 |
| `KNOWLEDGE-PUBLIC-REVISE <카드 id> <메모>` | 사용자가 카드에 고쳐 달라고 답했다. 메모대로 `--edit` 로 고친 뒤 새 버전을 다시 `--confirm` 한다 |
| `KNOWLEDGE-PUBLIC-REPLY R<n> <후보 수>` | 모든 후보의 결과가 정해져 한 번 답했다 |

이 줄은 상주 루프의 로그(`state/loop.log`)에 남는다. 표에 없는 `-RECEIVED`, `-CONFIRMED`, `-EDITED`, `-EXCLUDED` 는 진행 기록이다. `-WAIT`, `-REJECT-FAIL`, `-REPLY-FAIL` 은 다음 회차에 다시 시도하므로 이어서 나오면 이유를 확인한다.

공개 PR 은 머지 큐가 최신 기준 브랜치와 합친 결과로 다시 검사한다. 큐와 루프는 공개 PR 에 update-branch 를 하지 않고, 기준 브랜치 합치기는 게시 모듈이 같은 PR 에 올린다. `finish-pr` 은 공개 요청을 닫지 않는다.

요청으로 띄운 worker 의 사용자 결정 질문은 받은 메인이 자기 화면과 보드로 사용자에게 묻는다. 보낸 쪽에 넘기지 않는다.
받은 요청 목록은 `orch request list --open` 이다.
