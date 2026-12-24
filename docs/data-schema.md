# 저장 모델

이 저장소는 데이터베이스를 쓰지 않는다. 이 문서는 orch 가 저장소와 주고받는 파일 계약을 모은다.
`.orch/` 폴더 구조는 `orch paths --help` 가, 설정 키는 `orch config show --all` 이, 명령의 동작은 `orch` 의 도움말이 설명한다.
이벤트 핸들러와 실행 환경을 이렇게 정한 이유는 [ADR-009](adr/009-orch-event-handlers.md)와 [ADR-040](adr/040-orch-typescript-runtime.md)에 있다.

## 관리 원칙

저장 파일의 형식은 그 파일을 쓰는 코드 옆의 `<이름>.schema.ts` 하나가 정의한다. 이 문서는 어떤 파일이 있고 어디서 정의하는지 찾는 목차만 맡는다.

- **문서에 필드를 적지 않는다.** 필드의 뜻은 타입의 필드 옆 주석에, 지우는 때는 `STORED.cleanup` 에 적는다.
- **새 형식은 이 순서로 추가한다.**
  1. 파일을 쓰는 코드 옆에 `<이름>.schema.ts` 를 만들고 세 가지를 내보낸다. `STORED`(경로, 담는 것 한 문장, 지우는 때), 저장되는 모양 그대로의 타입, 읽은 값을 그 타입으로 바꾸는 함수다.
  2. 읽고 쓰는 코드는 타입과 함수를 이 파일에서 import 한다. orch 상태 파일이면 이름을 `skills/orch/scripts/lib/state-folders.ts` 의 `STATE_FOLDERS` 에 더한다.
  3. `node scripts/docs/render-schema-index.ts` 로 아래 목차를 다시 만들어 함께 커밋한다.
- **`STORED` 의 경로는 목차에만 쓰고, 여는 자리는 `skills/orch/scripts/lib/state-layout.ts` 가 정한다.** 파일을 여는 코드는 `STORED` 를 import 하지 않고 `stateFile` 을 쓴다.
- **schema 파일은 파일을 읽거나 쓰지 않고 `zod` 를 import 하지 않는다.** 의존 설치가 실패한 머신에서도 상태를 읽는 명령이 돌아야 한다.
- **아래 절의 옛 표에 있는 형식을 고칠 때는 그 형식을 schema 파일로 옮긴다.** 표의 행을 지우고, `scripts/repo-checks/stored-schemas-backlog.json` 에 있으면 그 줄도 지운다. 이 목록에는 새 이름을 더하지 않고, 폴더의 줄을 모두 지워도 폴더 이름과 대괄호 줄은 남긴다. 형식이 여럿인 폴더를 일부만 옮기면 폴더 줄을 남은 파일의 줄(`<폴더>/<파일>`)로 바꾼다.

`scripts/repo-checks/stored-schemas.spec.ts` 가 목차와 빠진 형식을 검사한다.

## 저장 파일 목차

`store/` 로 시작하는 경로는 orch 루트의 상태 파일이다. 폴더마다 절을 나눈다. 옛 배치의 자리는 [orch 루트에 더하는 파일](#orch-루트에-더하는-파일)의 설명을 따른다.
아직 옮기지 않은 형식은 아래 절의 표와 그 파일을 쓰는 코드의 머리 주석에 있다.

<!-- stored-schemas:start node scripts/docs/render-schema-index.ts 가 만든다. 직접 고치지 않는다 -->

### `loop/` 상주 루프와 코디네이터 터미널

아직 옮긴 형식이 없다.

### `workers/` worker 띄우기와 이어 띄우기

아직 옮긴 형식이 없다.

### `merge/` 머지 큐와 PR 추적

아직 옮긴 형식이 없다.

### `notices/` 이미 알린 것의 표시

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/notices/address-notice.json` | 코디네이터 터미널이 바뀐 것을 어느 상대 인스턴스에 알렸는지 적어 같은 터미널을 두 번 알리지 않게 한다. | [`address-notice.schema.ts`](../skills/orch/scripts/lib/distribution/address-notice.schema.ts) |
| `store/notices/approval-expired.json` | 상주 루프가 `APPROVAL-EXPIRED` 알림을 이미 보낸 승인 카드를 적어 같은 카드를 두 번 알리지 않게 한다. | [`approval-expired.schema.ts`](../skills/orch/scripts/loop/steps/approval-expired.schema.ts) |
| `store/notices/board-stale-notified.json` | 보드 동기화가 `갱신 필요` 로 이미 알린 단계를 적어 같은 항목, 단계, PR, 글을 동기화마다 다시 알리지 않게 한다. | [`board-stale-notified.schema.ts`](../skills/orch/scripts/lib/board/board-stale-notified.schema.ts) |
| `store/notices/decision-pending/<Run>.json` | 사용자 결정 가운데 코디네이터에게 이미 알린 것과 실패한 알림을 다시 낼 시각을 Run 마다 적는다. | [`decision-pending.schema.ts`](../skills/orch/scripts/lib/coordinator/decision-pending.schema.ts) |
| `store/notices/done-seen/<Run>.json` | 상주 루프가 Run 마다 이미 처리한 완료 보고와, 그 보고로 알리거나 worker 에게 되돌린 dispatch 를 적는다. | [`done-seen.schema.ts`](../skills/orch/scripts/loop/done-seen.schema.ts) |
| `store/notices/finish-missing.json` | 머지 뒤 마무리가 빠졌다고 `FINISH-MISSING` 으로 이미 알린 PR 을 적어 같은 PR 을 두 번 알리지 않게 한다. | [`finish-missing.schema.ts`](../skills/orch/scripts/loop/steps/finish-missing.schema.ts) |
| `store/notices/merged-notified.json` | 열린 PR 목록에서 사라진 내 PR 마다 worker 에게 머지를 알린 결과를 적어 같은 PR 을 다시 보지 않게 한다. | [`merged-notified.schema.ts`](../skills/orch/scripts/loop/steps/merged-notified.schema.ts) |
| `store/notices/notice-digest/<Run>.json` | 바로 보내지 않는 루프 알림을 Run 마다 모아 두었다가 주기마다 `DIGEST` 하나로 보내는 대기 목록이다. | [`notice-digest.schema.ts`](../skills/orch/scripts/lib/coordinator/notice-digest.schema.ts) |
| `store/notices/notice-digest/<Run>.network.json` | GitHub 조회가 연결 장애로 실패하고 있는 호스트를 적어 `NETWORK-DOWN` 과 `NETWORK-UP` 을 장애마다 한 번만 알리게 한다. | [`network-outages.schema.ts`](../skills/orch/scripts/lib/coordinator/network-outages.schema.ts) |
| `store/notices/notify-conflicts.json` | base 와 충돌한다고 이미 알린 PR 을 HEAD 와 충돌 파일마다 적어 같은 충돌을 두 번 알리지 않게 한다. | [`notify-conflicts.schema.ts`](../skills/orch/scripts/lib/pr/notify-conflicts.schema.ts) |
| `store/notices/orphans.json` | 주인 없이 남은 워크트리와 브랜치마다 판정과, 처음 본 시각, 알린 시각, 지울 예정 시각을 적는다. | [`orphans.schema.ts`](../skills/orch/scripts/lib/cleanup/orphans.schema.ts) |
| `store/notices/questions-closed.json` | dispatch 가 끝나 답할 곳이 없는 질문을 판정 근거와 함께 적어 다시 알리지 않게 한다. | [`questions-closed.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-closed.schema.ts) |
| `store/notices/questions-seen.json` | worker 의 질문을 코디네이터에게 마지막으로 알린 시각을 적어, 답이 없을 때만 정한 간격으로 다시 알리게 한다. | [`questions-seen.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-seen.schema.ts) |
| `store/notices/queue-dropped.json` | 머지 큐가 뺀 PR 가운데 루프 로그에 옮기고 `QUEUE-DROPPED` 로 알린 것을 적어 같은 이유를 두 번 알리지 않게 한다. | [`queue-dropped.schema.ts`](../skills/orch/scripts/loop/steps/queue-dropped.schema.ts) |
| `store/notices/queue-stuck.json` | 상주 루프가 `QUEUE-STUCK` 으로 이미 알린 멈춘 머지 큐를 적어 같은 멈춤을 두 번 알리지 않게 한다. | [`queue-stuck.schema.ts`](../skills/orch/scripts/loop/steps/queue-stuck.schema.ts) |
| `store/notices/stuck-prs.json` | 상주 루프가 `STUCK-PRS` 로 이미 알린 멈춘 PR 을 적어 루프가 다시 떠도 같은 PR 을 같은 이유로 다시 알리지 않게 한다. | [`stuck-prs.schema.ts`](../skills/orch/scripts/core/stuck-prs.schema.ts) |
| `store/notices/takeover-notice.json` | 메인을 넘겨받은 뒤 옛 Run 에 남은 worker 를 `OLD-RUN-WORKER` 로 마지막으로 알린 내용의 지문을 적어 같은 목록을 두 번 알리지 않게 한다. | [`takeover-notice.schema.ts`](../skills/orch/scripts/loop/takeover-notice.schema.ts) |
| `store/notices/test-times-notified.json` | 테스트 시간 기록이 CI 를 마지막으로 조회한 시각과 알림을 보낸 시각, 아직 보내지 못한 알림을 적는다. | [`test-times-notified.schema.ts`](../skills/orch/scripts/lib/records/test-times-notified.schema.ts) |
| `store/notices/unanswered/<Run>.json` | 오래 답하지 않은 기술 질문의 묶음을 Run 마다 적어 묶음이 바뀔 때만 `UNANSWERED` 를 알리게 한다. | [`unanswered.schema.ts`](../skills/orch/scripts/loop/steps/unanswered.schema.ts) |
| `store/notices/wait-important-lost.json` | 끊긴 worker 의 dispatch 가운데 이미 알렸거나 알리지 않기로 한 것을 적어 `WORKER-LOST` 를 두 번 보내지 않게 한다. | [`wait-important-lost.schema.ts`](../skills/orch/scripts/lib/worker/wait-important-lost.schema.ts) |

### `board/` 보드, 요청, 인계

아직 옮긴 형식이 없다.

### `notes/` 밤사이 기록과 지식 후보

아직 옮긴 형식이 없다.

### `records/` 지우지 않는 이력과 통계

아직 옮긴 형식이 없다.

### `gh/` GitHub 조회 캐시와 호출 기록

아직 옮긴 형식이 없다.

### `~/.cache/orch/` 머신 폴더

아직 옮긴 형식이 없다.

### 그 밖의 파일

아직 옮긴 형식이 없다.

<!-- stored-schemas:end -->

## orch 이벤트 핸들러 입력

### 위치와 실행

| 항목 | 값 |
| --- | --- |
| 위치 | `<orch 루트>/hooks/<이벤트>.ts`. orch 루트는 `ORCH_DIR` 이 없으면 주 checkout 의 `.orch/` 다 |
| 이벤트당 파일 | 하나다. 한 이벤트에 여러 일을 하려면 그 파일이 모듈을 import 해 순서를 정한다 |
| 실행 | `node --disable-warning=ExperimentalWarning <파일>`. 작업 디렉터리는 주 checkout 이다. `verify-merged` 만 합친 사본이다. 옛 셸 명령 칸은 `ORCH_CHECKOUT` 에서 돈다(`verify-merged` 는 사본) |
| 입력 | stdin 의 JSON 객체 하나 |
| 환경 | `ORCH_EVENT`, `ORCH_REPO`, `ORCH_DIR`, `ORCH_CHECKOUT`. `ORCH_CHECKOUT` 은 이벤트를 낸 명령이 `--repo` 로 받은 경로의 실경로이고, 연결된 워크트리면 그 워크트리다. 옮기는 명령이 만든 핸들러가 옛 명령을 이 경로에서 부른다. `PATH` 앞에 가드 shim 폴더를 두고 `ORCA`, `GH` 도 그 shim 을 가리킨다. `ORCH_REAL_ORCA`, `ORCH_REAL_GH` 는 가드 shim 이 부를 진짜 실행 파일의 절대경로이고, 찾지 못하면 넘기지 않는다. worker 지시는 `orch worker send` 로 보내고 Orca 가 깨운다. `ORCH_BIN` 은 orch 진입점(`skills/orch/bin/orch.ts`)의 절대경로로, 핸들러는 `node "$ORCH_BIN" worker send …` 처럼 새 꼴로 부른다. `ORCH_SCRIPTS` 는 orch `scripts` 폴더의 절대경로다. 다른 저장소 핸들러가 쓰는 계약이라 계속 넘기지만 스크립트는 그 아래 묶음 폴더(`worker/nudge-worker.ts` 꼴)에 있다. 코어 명령은 `ORCH_BIN` 으로 부른다. 가드는 보안 경계가 아니다([ADR-013](adr/013-orch-worker-stalled.md)) |
| 출력 | stdout 과 stderr 를 코어 출력에 `[hook <이벤트>] ` 를 붙여 옮긴다. 거부 이유는 stdout 의 마지막 빈 줄 아닌 줄이고, 없으면 `(이유 없음)` 이다 |
| 시간 제한 | 기본 120초. `before-merge`, `verify-merged`, `after-queue`, `after-deploy` 는 1800초. `config.json` 의 `hooks.timeouts.<이벤트>` 로 바꾼다. 넘으면 TERM, 10초 뒤 KILL 이다. 핸들러가 끝난 뒤 출력 파이프를 쥔 프로세스가 남으면 2초 뒤 그룹에 TERM, 다시 2초 뒤 KILL 이고, 판정은 핸들러의 종료 코드로 한다. 핸들러보다 오래 돌 일은 stdout 과 stderr 를 넘기지 않고 띄운다 |
| 동시 실행 | 같은 저장소의 같은 이벤트는 `<orch 루트>/store/loop/hooks/<이벤트>.lock` 을 잡고 하나씩 돈다. 잠금 파일은 배타 생성(`wx`)으로 만들고 pid 를 적는다. 다른 실행이 쥐고 있으면 0.5초 간격으로 다시 보며 그 이벤트의 시간 제한에 15초를 더한 만큼 기다린다. 쥔 쪽은 시간 제한과 KILL 유예 10초 안에 끝나기 때문이다. 넘으면 실패로 보고 `HOOK-FAIL <이벤트> lock` 이다. 같은 이벤트가 셋 이상 겹쳐 앞의 실행들이 시간 제한 가까이 돌면 뒤 실행이 이 실패로 끝나는 것은 의도한 동작이다. 죽은 pid 의 잠금은 고유 이름으로 옮긴 뒤 내용을 대조해 회수한다. 보장 범위와 남긴 경합은 `lib/coordinator/events.ts` 머리 주석의 "잠금" 이 소유한다 |

### 종료 코드

| 코드 | 거부할 수 있는 이벤트 | 나머지 이벤트 |
| --- | --- | --- |
| 0 | 통과 | 성공 |
| 10 | 거부. `HOOK-REJECT` | 실패로 본다 |
| 그 밖, 시간 초과 | 실패. 거부처럼 멈추고 `HOOK-FAIL` | 실패. 코어 동작은 이어 가고 `HOOK-FAIL` |

거부할 수 있는 이벤트는 `before-launch`, `before-merge`, `verify-merged`, `before-cleanup`, `worker-stalled` 다.
`worker-stalled` 에서는 막을 동작이 없어 10 과 그 밖의 코드가 넘김이다. 핸들러가 처리하지 않고, 코어가 그 Run 메일함에 `WORKER-STALLED` 를 쓴다. 로그에는 10 이면 `HOOK-REJECT`, 그 밖이면 `HOOK-FAIL` 이 남는다.
거부를 1 이 아니라 10 으로 둔 것은 의도한 거부와 예외로 죽은 핸들러를 구분하기 위해서다. node 는 잡지 않은 예외에 1 을 낸다.

### 공통 필드와 이벤트별 필드

입력 필드의 표는 `skills/orch/scripts/lib/coordinator/events.ts` 머리 주석이 소유한다. "공통 필드" 와 "이벤트별 필드" 가 그것이다.

5.2.0 전 설정의 환경 변수와 입력 필드 대응이다. `orch doctor migrate-hooks` 가 만드는 핸들러는 이 대응대로 이전 설정의 명령에 환경 변수를 채워 부른다.

| 옛 칸 | 이벤트 | 옛 환경 변수 → 입력 필드 |
| --- | --- | --- |
| `queue.before` | `before-merge` | `PR` → `pr.number`, `BRANCH` → `pr.branch`, `OWNER` → `owner`, `REPO` → `name` |
| `queue.verify_merged` | `verify-merged` | `$1`, `MERGE_COPY` → `copy`, `PR_HEAD` → `pr.head`, `BASE_HEAD` → `base_head`, `CHANGED_FILES` → `changed_files`, `OVERLAP_FILES` → `overlap_files` |
| `queue.after_merged` | `after-queue` | `MERGED_PRS` → `merged_prs`, `CODE_PRS` → `code_prs` |
| `finish.complete_cmd` | `after-deploy` | `{number}` 은 핸들러가 `pr.title` 에서 뽑는다. 정규식은 `finish.task_pattern` 을 옮겨 적고 설정의 그 칸은 남긴다 |

명령줄의 `PR번호:명령` 형식은 그대로 둔다. 그 PR 하나에만 붙이는 일회성 명령이라 핸들러로 옮기지 않는다. `before-merge` 핸들러 다음에 돈다. 입력의 `has_pr_command`는 빈 `PR:`도 true다.
`queue.before`에서 만든 핸들러만 이 값이 true면 기본 명령을 건너뛰어 기존 대체 동작을 지킨다. 수동 핸들러는 항상 실행한다.

## Grok 요금제 한도

`grok usage --json` 에서 유효한 한도를 얻지 못하면 로컬 로그인으로 결제 API 를 조회한다.

| 항목 | 읽는 값 |
| --- | --- |
| 로그인 파일 | `$GROK_HOME/auth.json`. `GROK_HOME` 이 비어 있으면 `~/.grok/auth.json` |
| 로그인 항목 | `https://auth.x.ai` 또는 `https://auth.x.ai::` 로 시작하는 항목의 `key`, `user_id`, `expires_at`. 만료까지 5분 이상 남은 로그인을 사용한다 |
| 결제 API | 기본 주소 `https://cli-chat-proxy.grok.com/v1`. `GROK_CLI_CHAT_PROXY_BASE_URL` 로 바꿀 수 있다 |
| 요청 | `GET /billing?format=credits` 를 먼저 호출한다. 주간 사용률이 없으면 `GET /billing` 을 호출한다. 요청당 10초까지 기다린다 |
| 헤더 | `Authorization: Bearer <key>`, `X-XAI-Token-Auth: xai-grok-cli`, `Accept: application/json`, `x-userid: <user_id>` |
| 주간 사용률 | `config.creditUsagePercent` 를 사용한다. 초기화는 `config.currentPeriod.end`, 없으면 `config.billingPeriodEnd`. 두 사용률이 모두 없으면 응답의 주간 기간이 결제 기간과 일치할 때 0% 로 본다 |
| 월간 사용률 | `config.used.val` 을 양수인 `config.monthlyLimit.val` 로 나눈 백분율. 초기화는 `config.currentPeriod.end`, 없으면 `config.billingPeriodEnd` |

초기화 시각은 epoch 밀리초로 바꾼다. 조회에 실패하거나 HTTP 401 또는 403 을 받으면 `USAGE-UNKNOWN` 에 이유만 남긴다.

## 사용자 결정 질문 형식

worker 가 `worker-ask` 로, 코디네이터가 사용자에게 묻는 결정 질문의 본문 형식이다. 보드가 이 형식을 읽어 결정 필요 항목을 그린다.

```text
결정: <무엇을 정하는지 한 줄>
배경: <왜 지금 정해야 하는지>
선택지:
- <선택지 이름>: <고르면 생기는 결과>
- <선택지 이름>: <고르면 생기는 결과>
권장: <선택지 이름>. <이유>
```

| 규칙 | 값 |
| --- | --- |
| 첫 줄 | `결정:` 으로 시작하고 그 뒤에 제목이 있다. 보드가 이 줄을 항목 제목으로 쓴다. 제목이 비면 보드는 형식이 없는 질문처럼 본문 앞부분을 보인다 |
| 화면 시안 | 사용자에게 보이는 화면이 바뀌는 결정에는 `결정:` 아래에 `종류: 화면` 과 `시안: <HTML 파일 절대경로>` 를 한 줄씩 둔다. `종류: 화면` 이 있는 블록에는 실제 파일을 가리키는 `시안:` 줄이 정확히 하나 있어야 한다. 표지가 없는 블록에는 시안 검사를 적용하지 않는다 |
| 선택지 | `- ` 로 시작하는 줄이 둘 이상이다 |
| 권장 | `권장:` 으로 시작하는 줄이 하나다. 보드가 제목 아래에 이 줄을 보인다 |
| 검사 | `worker-ask --decision` 이 형식을 보고, 어긋나면 묻지 않고 빠진 줄을 알리며 종료 코드 2 로 끝난다 |
| 여러 결정 | `결정:` 줄마다 블록이 나뉜다. 블록마다 위 화면 시안, 선택지와 권장 규칙을 따른다. 보드는 첫 결정 제목에 "외 N개" 를 붙이고 첫 권장안을 보인다. spec 인터뷰가 한 라운드의 결정을 한 질문으로 보낼 때 쓴다. 한 질문에는 4개까지 담는다(사용자에게 묻는 구조화 질문 도구가 한 번에 4개까지라서). 넘으면 `worker-ask` 가 묻지 않고 종료 코드 2 로 끝나며 4개씩 나눠 질문마다 보내게 한다 |
| 답 | 블록이 둘 이상이면 답은 블록 순서대로 `D1=<고른 답>` 한 줄씩이다. `worker-ask` 가 바로 받은 답은 빠진 번호를 stderr 로 알리고, 깨운 뒤 읽은 답은 `--check-answer <답> --question-file <보낸 파일>` 로 대조한다(빠지면 `MISSING D3` 와 종료 코드 2) |
| 긴 본문 | `--question-file <파일>` 로 보낸다. `--question` 과 함께 줄 수 없고, `--decision` 이면 파일 내용의 첫 줄을 검사한다 |
| 형식이 없는 질문 | 기술 질문이나 막힘 보고다. 보드는 지금처럼 본문 앞부분을 보인다 |
| 만료 줄 | 질문에 담은 값이 쓸 수 없게 되는 시각이다. `worker-ask --expires-at <ISO 시각>` 이 본문 끝에 `만료: <UTC ISO 시각>` 한 줄을 붙이고, 지난 시각이면 보내지 않는다. 상주 루프의 질문 알림 줄은 그 시각이 지나면 질문 앞에 `[만료됨]` 을 붙인다. 결정 질문과 형식이 없는 질문 모두에 붙일 수 있다 |

## config.json 에 더하는 절

`.orch/config.json` 은 절마다 객체 하나를 둔다. 모르는 키나 모르는 최상위 절은 사용법 오류다.
절과 키, 타입, 짝 조건, 기본값의 원본은 코드다. `orch config show --all <절|절.키>` 로 본다. 정의는 `skills/orch/scripts/core/config-keys.ts` 와 `config-details.ts`, 값 검사는 `config-schema.ts` 에 있다. 이 문서에 키 표를 두지 않는다.
orch 는 활성 키의 기본값을 담은 `.orch/config.reference.jsonc` 를 만들어 갱신한다. 실제 설정에는 기본값을 바꿀 키만 둔다.

값은 `orch config set`, 삭제는 `orch config unset` 으로 바꾼다(`orch config --help`). `orch config` 로 값을 바꾸거나 doctor 로 설정을 마이그레이션할 때는 `config.json.lock` 을 잡은 상태로 설정을 읽고 저장한다. [공용 파일 잠금 규칙](adr/029-board-write-lock.md)에 따라 저장을 마치면 잠금을 푼다.

`orch init --apply` 는 확인 파일(`orch-init-confirm/1`)에서 사용자가 고른 재정의 값과 공통 지시서의 값(`worker.common`)만 이 파일에 쓴다. 처음 쓰는 저장소에는 정리 표시만 든 공통 지시서 파일도 만든다. 확인 파일은 저장소 밖 임시 폴더에 두고, 채우는 법은 `orch init --help` 에 있다.

옛 `queue.hold_check` 설정이 남으면 `orch doctor` 가 삭제 명령을 안내한다. 해당 검사도 일반 CI 실패 알림을 따른다.

orch 5.2.0은 `queue.before`, `queue.verify_merged`, `queue.after_merged`,
`finish.complete_cmd`와 대응 명령줄 옵션 `--before`, `--verify-merged`,
`--after-merged`, `--complete-cmd`를 받지 않는다. 일반 런타임 명령은 남은 설정을
사용법 오류(종료 코드 2)로 거부하고, `orch-doctor`만 `INVALID-CONFIG`과 종료 코드 1로
알린다. worker와 머지 큐가 끝난 뒤 `orch doctor migrate-hooks --apply` 로 이벤트
핸들러로 옮긴다. `queue.verify_merged_when`과 `finish.task_pattern`은 계속 쓴다.

## 받는 메인 조회 결과

`orch request receiver --to <대상> --repo <송신 저장소> --json` 은 요청을 보내기 전에 받는 메인을 조회한다.
조회 결과는 종료 코드 0과 JSON 한 줄로 돌려준다.

| `state` | 뜻 | 추가 필드 |
| --- | --- | --- |
| `main` | 요청을 받을 메인이 있다 | `run` 은 받는 Run ID다. `via` 는 위임을 맡은 저장소의 절대 경로이며, 대상 저장소의 메인이 받으면 `null` 이다 |
| `none` | 요청을 받을 메인이 없다 | 없음 |
| `unknown` | Orca 조회에 실패해 메인을 판정할 수 없다 | `reason` 은 조회 실패 이유다 |

잘못된 인자나 저장소 경로는 기존 요청 명령과 같은 오류 형식인 `{ "code": "...", "reason": "..." }` 과 0이 아닌 종료 코드로 돌려준다.
`--json` 을 생략하면 `REQUEST-MAIN`, `REQUEST-NO-MAIN`, `REQUEST-MAIN-UNKNOWN` 중 하나로 시작하는 한 줄을 출력한다.

## 요청 응답

`orch request` 의 `send --json`, `get`, `propose-scope`, `answer-scope`, `mark-scope-applied`, `done --json`, `fail --json` 은 표준 출력에 JSON 객체 하나를 쓴다. 경고와 진단은 표준 오류로 나온다.
옵션과 종료 코드는 `orch request <동작> --help` 에, 전송 ID 로 같은 요청을 찾는 규칙은 [요청 설계](features/orch/orch-main-coordinator/design.md#명령-표)에 있다.

| 칸 | 뜻 |
| --- | --- |
| `id`, `delivery_id` | 받는 저장소의 요청 번호와 전송 ID. 전송 ID 없이 보낸 요청은 null 이다 |
| `state`, `reason` | `sent`, `accepted`, `held`, `rejected`, `done`, `failed` 중 현재 상태와 이유 |
| `response_version`, `changed` | 생성, 전달, 보드 반영, 상태, 이유, 범위, 결과가 바뀔 때마다 버전이 오른다. 첫 응답이 3일 수 있으니 이전에 받은 값보다 큰지만 비교한다. 전체 응답의 `changed` 는 true 다. `--after-version` 이 현재 버전과 같으면 `id`, `response_version`, `changed: false` 만 온다 |
| `delivery_state` | 메인 알림이 확인되거나 메인이 답했으면 `delivered`, 아직이면 `pending` |
| `board` | `to` 와 `from` 은 보드 항목 ID 다. 같은 보드를 쓰면 `from` 은 null 이다. `pending` 은 반영을 기다리는 쪽의 목록이다 |
| `result` | `merged_prs` 는 머지된 PR 주소, `deployment` 는 `success`, `not_required`, `unknown` 중 하나, `summary` 는 결과 요약 또는 null 이다. 기록한 결과가 없으면 `result` 가 null 이다. `--result-file` 도 이 꼴이다 |
| `scope_version`, `scope_body` | 현재 범위의 버전과 본문. 처음에는 1 과 최초 본문이다 |
| `scope_proposals` | 범위 변경 제안 목록. 제안마다 `proposal_id`, 기준 `scope_version`, 새 범위 `body`, `decision`(`pending`, `accepted`, `rejected`), `reason` 을 담는다 |
| `issue` | 요청으로 올린 기능 항목의 GitHub 이슈 주소. 이슈가 없으면 칸이 없다 |
| `title`, `body`, `applied_scope_version` | 받는 메인의 `get` 에만 있다. 제목, 최초 본문, 계획에 반영한 범위 버전이다 |

실패하면 `{ "code": "...", "reason": "..." }` 을 돌려주고, 해당 요청이 이미 있으면 `id` 를 더한다.
보내기에서 `id` 가 있는 `REQUEST-SEND-FAIL` 과 `REQUEST-SEND-UNCONFIRMED` 는 기록이 남은 것이다. 같은 전송 ID 로 다시 보내면 기존 번호가 돌아오고, 받는 저장소의 루프가 알림을 다시 보낼 때까지 `delivery_state` 는 `pending` 이다. 보드만 쓰지 못했으면 성공으로 응답하고 `board.pending` 에 남긴다. 알림은 다시 조회하라는 신호로만 쓰고, 최신 `response_version` 을 확인한다.

| `code` | 뜻 |
| --- | --- |
| `REQUEST-USAGE` | 인자나 결과 파일의 칸이 틀렸다. `reason` 에 틀린 칸과 허용 값이 있다 |
| `REQUEST-UNKNOWN` | 없는 번호이거나 최초로 보낸 저장소, Run 과 다르다 |
| `REQUEST-VERSION-MISMATCH` | `--after-version` 이 현재 버전보다 높다 |
| `REQUEST-NO-MAIN`, `REQUEST-SELF` | 받을 메인이 없다. 보낸 Run 이 받는 메인이다 |
| `REQUEST-DELIVERY-CONFLICT` | 같은 전송 ID 로 저장한 제목이나 본문이 다르다. 제목은 공백을 한 칸으로 모으고 본문은 줄바꿈을 통일하고 양끝 공백을 뺀 뒤 비교한다 |
| `REQUEST-SCOPE-VERSION-MISMATCH` | 준 범위 버전이 현재 버전과 다르다. 그 사이 새 범위를 수락했다 |
| `REQUEST-SCOPE-NOT-APPLIED` | 수락한 범위를 계획에 반영했다는 표시가 없다 |
| `REQUEST-WORK-REMAINING` | 연결된 PR, worker, 단계, 후속 작업이 남았거나 보드를 읽지 못했다 |
| `REQUEST-RESULT-REQUIRED` | `done` 에 결과가 없거나, 결과에 머지된 PR 도 요약도 없다 |
| `REQUEST-RESULT-UNCONFIRMED` | 결과의 PR 이나 배포가 기록한 근거와 다르다. `done` 에서 배포가 `unknown` 이거나, 배포가 필요한 저장소의 PR 인데 `success` 가 아니어도 이 코드다 |
| `REQUEST-PR-LOOKUP-FAIL` | PR 의 머지 여부를 조회하지 못했다. 요청은 그대로다 |
| `REQUEST-FINISHING` | 머지 뒤 마무리가 요청을 닫는 중이다 |
| `REQUEST-CLOSED`, `REQUEST-REFUSED` | 이미 끝난 요청이다. 지금 상태가 받지 않는 답이다 |
| `REQUEST-KNOWLEDGE-REQUIRED`, `REQUEST-KNOWLEDGE-UNKNOWN` | `done`, `fail` 에 지식 점검이 빠졌다. 없거나 뺀 지식 후보 ID 다 |
| `REQUEST-SCOPE-CONFLICT`, `REQUEST-SCOPE-UNKNOWN` | 같은 제안 ID 의 내용이나 이미 한 답과 다르다. 없는 제안이다 |
| `REQUEST-MAIN-UNKNOWN`, `REQUEST-REPO-FAIL` | 받는 메인을 판정하지 못했다. 저장소를 찾거나 읽지 못했다 |

## 보드 파일

보드의 기본 위치는 Git 작업 트리의 `.orch/board.json`이다. Git 밖에서 시작한 세션은 `~/.orch/board.json`을 사용한다. 옛 `.omc` 경로의 보드는 읽지 않고, 그 파일만 남았으면 옮길 자리를 알린다. `finish.board`로 명시한 위치가 기본값보다 앞선다. 경로 선택과 이전 방법은 [work-board README](../extensions/work-board/README.md#보드에-항목-적기)와 `orch paths check` 의 출력에 있다.

| 보드 항목의 칸 | 값 |
| --- | --- |
| `priority` | 선택 값. 1부터 `Number.MAX_SAFE_INTEGER`까지의 정수로, 숫자가 작을수록 같은 상태 묶음에서 먼저 보인다. 같은 값이거나 값이 없는 항목끼리는 파일 순서를 따른다. 값을 지우면 이 칸을 생략한다 |
| `feature` | 저장소 기준 기능 폴더 경로. 스펙 PR 에서 기능 폴더를 확인하기 전에는 생략한다 |
| `feature-repo` | 기능 폴더가 속한 저장소의 주 checkout 실경로. `feature` 와 함께 쓴다 |
| `feature-final-pr` | 기능의 마지막 단계를 머지한 PR 번호. 끝난 단계 줄을 정리한 뒤에도 남은 단계가 끝나면 항목을 닫는 데 쓴다 |
| `pr-rows` | 기능 항목의 PR 줄 목록. 설계의 "PR 나눔" 표로 만든다. 줄은 고정 `id`, 표 순번 `number`(표에서 빠진 줄은 `null` 이고 옛 순번은 `was`), `name`, `requirements`, 앞 줄의 id 목록 `after`, 자동 `status` 와 기본 기다림 `wait`, 코디네이터가 적은 `progress`(문구와 적을 때의 상태)와 `wait-note`, 마지막으로 성공한 열린 PR 조회 값 `open`, 결정 대기 `decision`, 걸린 실제 PR 목록 `prs`(`repo`, `number`, `merged`)를 둔다. `set` 으로 쓰지 못한다. 형식은 `extensions/work-board/bin/board.ts` 머리 주석의 "PR 줄" 이 소유한다 |
| `pr-rows-design` | PR 줄에 마지막으로 적용한 설계 PR 의 머지 커밋. 같은 설계를 두 번 적용하지 않고 더 새 설계만 적용하는 데 쓴다 |
| `feature-final-report` | PR 없이 기능의 마지막 단계를 끝낸 worker 의 dispatch id |
| `request-from` | `orch request` 로 받은 요청 항목의 보낸 저장소 이름. 같은 저장소 안의 요청이면 생략한다. 창이 제목 앞 `[<이름> 요청]` 으로 그린다 |
| `request-to` | 보낸 쪽 요청 항목의 받는 저장소 이름. 창이 제목 앞 `[<이름> 에 보낸 요청]` 으로 그린다 |
| `issue` | 항목의 GitHub 이슈 주소(`https://github.com/<owner>/<repo>/issues/<번호>`). 두 맥 협업의 맡음 판정과 인계가 읽는다. 없으면 맡음 확인 없이 지금처럼 동작한다 |
| `claim` | 이슈 판정으로 쓴 맡은 쪽 표시 글(`맡음: <계정> / <맥 이름>`, `넘기는 중: <보내는 맥> → <받는 맥>`, `맡은 쪽 없음`). `orch board claim` 과 인계가 쓰고 창이 `issue` 와 함께 칩으로 그린다. 판정은 `skills/orch/scripts/lib/distribution/claims.ts` 가 소유한다 |
| `handoff` | 끝나지 않은 맥 사이 인계 번호(`ho-<시각>-<글자>`). 보내는 맥은 원본을 내릴 때까지, 받는 맥은 회신할 때까지 둔다. `board.ts del --if-handoff` 가 이 값이 같을 때만 지운다. 기록은 `store/board/handoffs/` |
| `done-reason` | `orch board set <항목> done --reason "<이유>"` 로 끝나지 않은 wait 단계를 남긴 채 완료할 때 적은 이유. 없으면 생략한다. 자동 완료는 이 칸을 쓰지 않는다 |
| `absorbed` | 아침 정리(`orch board tidy`)가 이 항목에 합친 항목의 id 목록. 이 칸이 있으면 PR 머지가 그 PR 의 단계만 끝내고, 지시서에 적힌 옛 id 는 이 항목으로 찾는다. `set` 으로 쓰지 못한다. 규칙은 [아침 보드 정리 설계](features/board/board-morning-tidy/design.md)에 있다 |
| `createdAt` | 항목을 만든 시각. `set` 으로 새 항목을 만들 때와 `worker-add` 가 항목을 만들 때 남긴다. 다른 세션 PR 연결은 이 시각, 없으면 가장 이른 worker 줄의 `at`, 없으면 연결 기록에 남긴 처음 본 시각보다 먼저 머지된 PR 을 기록하지 않는다. 형식은 `extensions/work-board/bin/board.ts` 머리 주석이 소유한다 |
| `auto-undo` | 마지막 자동 반영 하나. `kind` 는 `merge`, `link`, `check` 이고 `pr`, `at`, `before`, `after` 를 둔다. `set` 으로 쓰지 못하고 창에 그리지 않는다. 규칙은 `extensions/work-board/references/behavior.md` 의 자동 반영 기록과 되돌리기 절이 소유한다 |
| `auto-undone` | 되돌린 머지와 연결의 PR 번호 목록. 확인 통과를 되돌린 경우는 넣지 않고, 다시 연 단계의 `checks` 정의를 지운다 |
| `approval-decline-handled` | 보드에 반영한 게시 거절의 `{id, version, closedAt}` 목록이다. `id`는 카드 ID다. 보드 변경과 함께 써서 재시도에서 같은 보드 변경을 건너뛴다. 칸이 없으면 빈 목록으로 본다. 새 거절을 반영할 때 닫힌 시각이 7일을 넘긴 표지를 정리한다 |
| `checks` | 배포 뒤 확인 정의 목록. 항목은 `step`, `run`, `expect`, `pr`, `attachedAt`, `body` 다. `body` 는 붙일 때 단계 글에서 번호를 뺀 것이고 없으면 생략한다. `orch board check` 의 `--command` 가 `run` 에 들어간다. `set` 으로 쓰지 못한다. 실행 상태는 `store/board/board-checks.json` |

## 보드 항목의 worker 줄

항목의 `workers`는 worker 줄 목록이다. 필드가 없는 옛 항목은 대표 칸(`worktree`, `branch`)으로 읽는다. 선택 이유는 [ADR-033](adr/033-board-item-worker-rows.md)에 있다.

| 칸 | 값 |
| --- | --- |
| `role` | `impl`(구현), `follow`(후속), `review`(리뷰), `verify`(검증) |
| `dispatch` | dispatch id 또는 `null` |
| `worktree` | 워크트리 이름. 줄의 열쇠 |
| `branch` | 브랜치 이름 또는 `null` |
| `pr` | PR 번호 또는 `null`. 리뷰, 검증은 대상 PR |
| `todo-steps` | `1=3,2=4`. PR 없는 지시서로 단계를 만든 줄만 갖는다. 지시서 "할 일" 번호와 보드 단계 번호의 짝이고, 루프가 `worker_done` 의 `steps=` 를 단계 번호로 옮길 때 쓴다. 끝난 단계 지우기가 번호를 다시 매기면 함께 바꾼다 |
| `stages` | `merge=M`(기본 "PR 머지" 한 줄) 또는 옛 두 줄 항목의 `pr=N,merge=M`. 앞 PR 이 열린 채 새 브랜치로 붙은 후속 줄만 갖는다. 그 PR 의 단계 번호이고 없으면 칸이 없다. 끝난 단계 지우기(`orch board clear-done`)가 끝난 PR 단계를 지우면 `merge=M` 만 남고, merge 단계까지 지우면 칸을 지운다 |
| `feature-steps` | 이 PR 이 맡은 기능 단계 번호를 쉼표로 이은 값. 끝난 단계를 지우면 남은 번호를 다시 매긴다 |
| `pr-row` | 이 worker 가 배정된 PR 줄의 고정 id. 지시서의 `board.pr_row` 는 설계 표의 번호이며, 띄울 때 그 번호를 PR 줄의 id 로 바꿔 기록한다. 이 worker 가 연 PR 은 그 줄에 걸린다 |
| `pr-row-lost` | 배정된 PR 줄이 새 "PR 나눔" 표에서 없어져 배정이 풀렸다는 표시. 다시 배정하면 지운다 |
| `feature-report` | PR 없이 맡은 기능 단계의 성공 보고 반영 상태. `pending` 은 반영 전이고 `done` 은 반영 후다 |
| `status` | `working`, `done`, `lost`(보고 없이 끊김) |
| `at` | 더하거나 다시 띄운 시각 |
| `endedAt` | 끝난 시각 또는 `null` |

같은 워크트리로 다시 띄우면 기존 줄을 바꾸고 역할은 유지한다. 브랜치는 줄의 값이며 열쇠에 넣지 않는다.
대표 칸은 가장 최근의 작업 중 구현, 후속 줄이다. 그런 줄이 없으면 마지막 값을 두고, 리뷰, 검증 줄은 대표가 되지 않는다. 대상 항목을 못 찾아 새로 만든 리뷰 항목은 기존처럼 리뷰 worker 를 대표로 둔다.

띄우기는 `board.ts worker-add`로 줄을 쓰고, 보드 맞추기는 루프가 넘긴 `--worker-ends`와 사라진 워크트리를 보고 `worker-end`를 부른다. 줄과 대표 칸은 같은 보드 잠금 안에서 바뀐다. 옛 대표 워크트리가 비었으면 옮길 줄을 만들지 않는다. 옛 대표를 처음 옮길 때 이력의 워크트리와 현재 Orca dispatch 가 살아 있는지 확인하고, 끝났으면 끝난 줄로 남긴다. Orca 조회 실패는 모름으로 보고 dispatch 를 작업 중으로 옮겨 다음 동기화에서 확인한다. worker 줄만 바꾸면 `stepAt`과 단계 줄 지문은 그대로다.

## 세션 마무리 출력

`orch session wrapup [--force]`(`skills/orch/scripts/session/session-wrapup.ts`)의 stdout 이다. 코디네이터가 이 줄을 읽어 대화에 보고한다.
판정 기준은 [세션 마무리 설계](features/orch/coordinator-session-wrapup/design.md)가 소유하고, 이 절은 줄 꼴만 정한다.

묶음 제목은 아래 순서로 한 번씩 나온다. 제목 줄은 `[<제목>]` 이고, 항목은 `- ` 로 시작한다.

| 제목 | 항목 |
| --- | --- |
| `남은 일` | 부른 Run 의 루프 종료를 막는 일이다. worker 는 `<Task 또는 dispatch> <워크트리> <사유>` 이고 사유는 `작업 중`, `답 대기`, `입력 대기`, `PR 열림(<브랜치>)` 이다. 큐는 `머지 큐 pid <pid> PR #<번호>`, 마무리는 `머지 뒤 마무리 pid <pid> PR #<번호>` 다. 소유 Run 을 확인하지 못한 큐와 마무리는 뒤에 `Run 을 확인하지 못했다` 가 붙는다 |
| `오류, 끊김 worker` | 루프를 막지 않는 worker 다. 사유는 `오류로 멈춤`, `연결 끊김(<이유>)` 이다 |
| `정리 결과` | `orch cleanup sweep --apply` 상세 출력의 줄마다 `- ` 를 붙인 것이다. 정리가 실패하면 stderr 줄과 `확인 실패: 정리 명령이 종료 코드 <N> 로 끝났다` 가 더 붙는다 |
| `루프 상태` | 항목 하나다. 첫 낱말이 판정이다(아래 표) |
| `보드 대기` | 보드의 `wait` 항목이다. `<항목 id> <제목>` 이고 보드 창과 같은 우선순위 차례다 |
| `외부 대기` | 위 항목의 대기 사유 가운데 외부 답, 회신, 배포를 기다리는 줄이다. `<항목 id> <대기 사유>` 이다. 고르는 규칙은 `extensions/work-board/hooks/wait-reasons.js` 의 `externalWaitReasons` 머리 주석이 소유한다 |
| `승인 대기` | 모든 Run 의 열린 승인 카드다. `<카드 id> <제목>` 이다 |
| `판정할 개선 후보` | 상태가 `후보` 인 개선 후보다. `<저장소 이름> <제목> (<slug>)` 이다. 이 저장소의 읽지 못한 후보 파일은 `확인 실패: <저장소 이름> <이유>` 이고 묶음이 실패다. 다른 저장소의 것은 `읽지 못해 건너뜀: <저장소 이름> <이유>` 이고 실패로 세지 않는다. Orca 저장소 목록을 읽지 못하면 이 저장소의 후보만 읽고 `확인 실패: Orca 저장소 목록을 읽지 못해 이 저장소의 후보만 읽었다: <이유>` 가 붙는다 |
| `열린 PR` | 보드 창과 같은 한도와 차례의 열린 PR 이다. `#<번호> <제목> (<브랜치>, <머지 판정>)` 이다. 한도만큼 나오면 한도까지만 보였다는 줄이 끝에 붙는다 |
| `지식 점검` | 첫 줄은 `오늘 적힌 지식 후보 <N>건` 이나 `오늘 적힌 지식 후보 없음` 이다. 후보마다 `<주제> [<상태>] (<후보 id>)` 가 이어지고, `from-workers/knowledge/` 에 옮기지 않은 지식 파일마다 `옮기지 않은 지식 파일: <절대경로>` 줄(옮김 기록을 읽지 못하면 `옮기지 않은 지식 파일: 확인 실패: <이유>` 한 줄)이 오고, 끝에 `출처 꼴 예: <예>` 와 `--criteria-checked` 를 붙인 `orch knowledge add` 로 적으라는 안내 줄이 붙는다. 오늘은 한국 시간 06시 경계의 날과 이 머신의 날이고 상태와 적은 쪽을 가리지 않는다. 읽기에 실패하면 첫 줄이 `확인 실패: <이유>` 다 |
| `다른 Run의 남은 일` | 같은 저장소의 다른 Run 의 worker, 큐, 마무리다. 줄 앞에 `Run <Run ID> ` 가 붙는다 |
| `오늘 끝낸 일` | 오늘(한국 시간 06시 경계) 끝낸 일이다. 차례는 보드 항목, PR, 요청이다. 보드에서 `status` 가 `done` 이고 `stepAt` 이 오늘인 항목은 `<항목 id> <제목>` 이다. `stepAt` 이 없거나 시각이 아니면 넣지 않는다. 오늘 머지된 PR 은 `#<번호> <보드 항목 제목>` 이다. 번호는 머지가 확인된 뒤 한 번만 남긴 `store/merge/merged-at/<번호>` 의 시각이 오늘인 파일이고, 제목은 그 번호가 `merged-pr` 이나 `pr` 에 있는 첫 보드 항목이다. GitHub 를 다시 부르지 않는다. 그 파일이 없고 `queue/finish-<번호>.out` 도 없으며 오늘 끝난 항목의 `merged-pr` 이 번호 하나뿐이면 그 번호를 쓴다. 확인 전 로그나 다시 쓴 로그의 수정 시각은 쓰지 않는다. 받은 요청 가운데 완료나 실패 이력의 마지막 시각이 오늘인 것은 `REQ<번호> 「제목」` 이다. 거절은 넣지 않는다. 읽기에 실패하면 `확인 실패: <이유>` 를 더하고 종료 코드는 바꾸지 않는다 |

빈 묶음은 `- 없음`, 읽지 못한 묶음은 `- 확인 실패: <이유>` 다. 제목, 경로, 사유 안의 줄바꿈은 공백으로 바꾼다.

| 루프 상태 첫 낱말 | 뜻 | 종료 코드 |
| --- | --- | --- |
| `STOPPED` | 이 Run 의 마지막 등록을 빼고 루프 프로세스가 끝났다. `pid=<pid>` 가 붙는다 | 0 |
| `LEFT` | 이 Run 의 등록만 뺐다. 다른 Run 때문에 루프는 계속 돈다. `pid=<pid> runs=<남은 Run>` 이 붙는다 | 0 |
| `ABSENT` | 끌 루프가 없다. 다른 Run 의 루프나 Run 없는 루프가 돌면 `pid=<pid> runs=<Run 또는 ->` 가 붙는다 | 0 |
| `BUSY` | 남은 일이 있고 `--force` 가 없어 끄지 않았다 | 3 |
| `UNBOUND` | 루프가 도는데 세션이 Run 에 묶이지 않았다 | 4 |
| `FAILED <이유>` | 조회, 정리, 종료가 실패했거나 큐, 마무리의 소유 Run 을 확인하지 못했다. 루프는 끄지 않았거나 끝났는지 모른다 | 1 |

다른 Run 의 조회 실패나 보고 묶음(`보드 대기` 부터 `열린 PR` 까지)의 읽기 실패처럼 루프 판정과 무관한 실패가 있으면 루프 상태는 실제 상태로 두고 종료 코드만 1 이다. `지식 점검` 묶음과 `오늘 끝낸 일` 묶음의 읽기 실패는 각 묶음 안의 `확인 실패:` 줄로만 알리고 종료 코드를 바꾸지 않는다. 사용법 오류는 stderr 에 쓰고 종료 코드 2 다.

## orch 루트에 더하는 파일

이 표에는 다른 저장소나 보드가 읽는 파일만 적는다.
`store/<폴더>/<이름>` 은 상태 파일이다. 이름마다의 폴더는 `skills/orch/scripts/lib/state-folders.ts` 의 `STATE_FOLDERS` 가 정한다.
상주 루프가 옮기기 전의 저장소와 되돌린 저장소에서는 같은 파일이 `state/<이름>` 에 있다. 지금 경로는 `orch paths state/<이름>` 으로 보고, 저장소가 어느 쪽인지는 `orch paths layout` 으로 본다.

| 경로 | 담는 것 | 지우는 때 |
| --- | --- | --- |
| `config.reference.jsonc` | 활성 설정 키의 기본값과 설명을 주석과 함께 담은 JSONC. orch 가 설치된 번들로 만들고, 새 번들로 저장소에서 orch 를 처음 부를 때 갱신한다. 머리 줄의 `orch-config-reference stamp=` 표지로 번들을 구분하고, 표지가 없는 같은 이름 파일과 Git 이 추적하는 파일은 보존한다. 저장소의 실제 값은 쓰지 않는다. 만드는 규칙은 `skills/orch/scripts/lib/setup/config-reference.ts` 머리 주석이 소유한다 | 지우지 않는다. 지우면 다음 orch 실행이 다시 만든다 |
| `queue/launch-wait.json` | 저장소의 worker 띄우기 대기 목록. 인자와 등록 순서, 알림 결과는 [worker 대기 목록 설계](features/orch/machine-load/design.md#worker-대기-목록pr2) 를 따른다. 분배가 읽는 칸 `item`(띄우기가 찾은 보드 항목 id), `stage`(지시서의 첫 기능 단계), `distributeNote`(넘기지 못한 이유), 검증 지시서를 등록한 번호 `verification`(없으면 항목의 id 가 번호다. 옛 기록에는 없다), 클라우드에서 시작할 수 있다는 `cloud` 와 그 상태인 `cloudPending`, `cloudFirst`, `cloudBlocked`, `cloudReturned` 는 `skills/orch/scripts/lib/launch/launch-queue.ts` 머리 주석이 소유한다. 시작 전에 잠깐의 문제로 거절된 항목은 `retry` 에 다시 시도한 횟수 `count`, 다음 시각 `at`(ms), 이유 `reason`, 초기화 시각을 기다려 횟수로 세지 않았다는 `reset`, 맥 계정의 사용 한도일 때의 초기화 시각 `limitResetAt`(ms)을 적는다. 이 한도는 먼저 풀릴 수 있어 `at` 이 15분 뒤를 넘지 않는다. 열린 PR 상한(설정 `pipeline.max_open_prs`)을 보는 새 작업은 `newWork`(PR 을 열면 `pr`, 열지 않으면 `no-pr`), 상한에 걸린 이유 `prHold`, 이번 한 번만 넘긴 이유 `openPrAck` 를 적는다. 옛 기록에는 `retry` 가 없고, 옛 버전은 이 칸을 무시하고 바로 다시 시도한다 | 상주 루프가 결과를 알린 뒤 뺀다. 대기 중이거나 결과 알림만 남은 항목은 `orch worker wait-drop <id>` 로 뺀다 |
| `queue/open-pr-starts.json` | 열린 PR 상한을 켠 저장소에서 자리를 받았지만 아직 띄운 기록을 남기지 않은 새 작업. 줄마다 `branch`, `pid`, `identity`(프로세스의 시작 시각과 명령줄)를 적는다. 세는 범위는 [열린 PR 상한이 세는 작업](#열린-pr-상한이-세는-작업) 을 따른다 | 프로세스가 끝난 줄은 세지 않고, 다음 띄우기가 쓸 때 뺀다 |
| `state` (파일) | 상태 파일을 옮긴 저장소의 표지. 옛 버전이 이 자리에 폴더를 다시 만들지 못하게 막고, 새 위치와 되돌리는 방법을 적어 둔다 | `orch paths layout revert` 가 되돌릴 때. 지우면 다음 명령이 다시 만든다 |
| `store-gate/` | 상태를 옮기는 일과 쓰는 일이 겹치지 않게 하는 파일. 명령마다의 사용 표시, 옮기는 프로세스의 잠금 `mover.lock`, 진행 기록 `move.json`, 마지막 결과와 못 옮긴 이유 `last.json`, 되돌린 뒤 자동 옮기기를 끈 표시 `hold.json`. 형식은 `skills/orch/scripts/lib/state-move.ts` 머리 주석이 소유한다 | 사용 표시와 진행 기록은 일이 끝나면 지운다. `hold.json` 은 `orch paths layout enable` 이 지운다 |
| `store/unknown/` | 옮길 때 orch 가 모르던 이름, 받을 Run 을 모르는 옛 알림, 옮기는 동안 옛 버전이 다시 만든 파일(`late-<시각>/`) | 명령이 지우지 않는다 |
| `store/records/common-rules/<시각>-spec-common.md` | `orch spec common-migrate --apply` 가 보관한 옛 공통 지시서의 원본. 되돌릴 때 쓰고 자동으로 지우지 않는다 |
| `store/workers/cloud-sessions.json` | 클라우드 세션에서 도는 작업과 끝난 작업. 작업마다 상태, 지시서, 브랜치, 요청한 모델과 실제 모델, 시각(시작, PR 열림, 끝남), 세션 주소, PR 번호, 보낸 알림을 담는다. 시작 확인에는 선택 칸 네 개를 쓴다. `startSignal` 은 첫 지시로 브랜치를 push 하게 했다는 표시, `startSeenAt` 은 원격에서 그 브랜치를 처음 본 시각, `retry` 는 글을 다시 보낸 횟수(`count`), 마지막 시각(`at`), 결과(`result`), `branchCheckedAt` 은 다시 시도를 다 쓴 작업의 브랜치를 마지막으로 fetch 한 시각이다. 실패한 fetch 도 적는다. `startSignal` 이 없는 옛 기록은 시작을 확인하지 않는다. 형식과 상태는 `skills/orch/scripts/lib/cloud/records.ts` 가 소유하고 다른 모듈은 직접 쓰지 않는다. 세션 주소가 있어 공개하는 글에 옮기지 않는다 | 지우지 않는다. 끝나지 않은 작업은 `orch worker cloud-done --id <id>` 로 끝낸다 |
| `store/records/remote-runs.jsonl` | 원격 실행 시도 기록. 한 줄에 `{at, repo, worktree, host, hostname, command, result, code?, reason?}` 하나다. `command` 는 앞 500자까지만 적는다. `result` 는 `passed`, `failed`, `unavailable`, `mismatch`, `stopped` 다. 형식은 `skills/orch/scripts/slot/remote-run.ts` 머리 주석이 소유한다. `ORCH_DIR` 를 보지 않는 기본 orch 루트에 쓴다 | 지우지 않는다. 회사 코드가 어디로 갔는지 나중에 확인하는 근거다 |
| `store/records/orphan-history.jsonl` | 주인 없는 대상 가운데 지운 것과, 지울 예정이었다가 주인이 생기거나 바뀐 것. 한 줄 `{at, event, key, branch, tip, reason, path?, ignored?}`. `event` 는 `discarded`, `owner`, `changed` 다. 형식은 `skills/orch/scripts/lib/cleanup/orphan-record.ts` 가 소유한다 | 지우지 않는다 |
| `store/gh/cache/<키>.json` | orch 가 감싼 gh 읽기 조회의 응답 캐시. `{expires, fetched?, generation, scopes?, result}` 이고 `expires` 와 `fetched` 는 ms 시각이다. `fetched` 는 응답을 받으려고 gh 를 실행하기 시작한 시각이며, 틱 안의 캐시를 끈 열린 PR 목록 조회는 그 틱이 시작한 뒤에 받은 응답만 쓴다. `scopes` 는 이 조회가 기대는 범위의 표시이고, 같은 폴더의 `scope-<범위>` 파일 내용과 다르면 쓰지 않는다. 범위는 `skills/orch/scripts/lib/github/gh-scope.ts`, 형식은 `skills/orch/scripts/lib/github/gh-budget.ts`, 기본 유지 시간도 같은 파일이 소유한다 | 쓰기가 바꾸는 범위의 파일을 지운다. 범위를 모르는 쓰기는 폴더를 모두 비운다. 지워도 된다 |
| `store/gh/logs/<UTC 날짜>.jsonl` | orch 가 감싼 gh 호출 기록. 한 줄에 `{time, command, endpoint?, lookup?, durationMs, cacheHit, caller, rateLimited?}` 하나다. `endpoint` 는 REST 호출의 종류, `lookup` 은 무엇을 물었는지 구분하는 정해진 이름이다. `caller` 는 부른 단계(`loop readOpenPrs`, `queue merge`, `queue reserve`, `queue gate` 등)이고, `rateLimited` 는 한도 초과 공유 표시 때문에 실행하지 않은 호출에만 `true` 다. 인자와 응답은 남기지 않는다. 형식은 `skills/orch/scripts/lib/github/gh-budget.ts`, 이름 규칙은 `lib/github/gh-caller.ts` 가 소유하고, 읽는 법은 `orch doctor gh-usage --help` 에 있다 | 정리 작업이 `cleanup.gh_log_days` 가 지난 날짜 파일을 옮긴다 |
| `store/gh/rate-limit.json` | 이 저장소의 호출이 받은 GitHub API 한도 초과 표시. 형식은 머신 폴더의 `github/rate-limit.json` 과 같고, `account` 는 인증 환경 변수만의 해시, `machineAccount?` 는 머신 폴더의 `account` 와 같은 값이다. 이 파일만 읽는 옛 버전과 함께 돌 때 쓰려고 같은 표시를 여기에도 적고, 읽을 때는 둘 다 본다 | 새 표시를 적을 때 지난 항목을 뺀다. 지워도 된다 |
| `store/merge/review-requests.json` | 상주 루프의 봇 리뷰 재확인 기록. `{ <PR 번호>: { head, since, next?, last? } }` 이고 `since`, `next` 는 ms 시각이다. `since` 는 HEAD 를 처음 본 시각이나 마지막으로 확인한 시각, `next` 는 다음에 읽을 시각이다. `last` 는 마지막 확인 결과로 `receipt`(지금 HEAD 의 봇 영수증이 있어 같은 HEAD 동안 다시 읽지 않는다)나 `requested`(이미 요청해 간격을 늘려 다시 읽는다)다. 둘 다 없으면 `since` 에서 `queue.auto_review.request_after_sec` 가 지나면 읽는다. 형식과 판정은 `skills/orch/scripts/loop/steps/review-request.ts` 의 `nextRecheck` 가 소유한다. 같은 이름 옆 `.lock` 을 잡고 임시 파일을 쓴 뒤 이름을 바꾼다 | 열린 내 PR 목록에 없는 번호를 루프가 지운다. HEAD 가 바뀌면 그 PR 의 기록을 새로 쓴다 |
| `store/loop/main-open.json` | 승인받아 열고 아직 메인이 되지 않은 터미널. `terminal` 은 터미널 핸들이며 여는 중이거나 결과를 모르면 null 이다. `agent` 는 Claude 또는 Codex 이며 기본 모델은 `model: null` 로 적는다. `opened_at` 은 열기 직전 ISO 8601 UTC 시각, `agent_seen` 은 그 터미널에서 에이전트를 확인한 적이 있는지다. `main-open.lock` 안에서 옆 파일에 쓴 뒤 이름을 바꾼다. [받는 메인 열기 설계](features/orch/no-main-open/design.md#연-세션-기록)가 규칙을 정한다 | 그 터미널로 루프를 시작하거나, 보내는 쪽이 그 터미널을 메인으로 확인하면 지운다. 핸들이 null 인 기록은 보내는 쪽이 살아 있는 메인을 찾으면 지운다. 없어진 터미널은 새 세션을 열 때 교체한다 |
| `store/board/approvals.json` | 승인 대기와 이력. [승인 설계의 저장 꼴](features/board/board-approval/design.md#저장-꼴)을 따른다. `finish.board` 가 다른 루트의 보드를 가리키는 저장소는 그 루트의 파일이다. `declined`는 거절 이력이다. 미리보기 정리가 `cleanup.folder_days`를 지난 `approved`, `revise`를 닫으면 `cancelled`와 `reason: expired`를 쓰고 `closedAt`은 유지한다 | 쓰기마다 끝난 지 7일이 지난 기록을 지운다. 열린 기록과 마지막 버전 번호는 남긴다 |
| `store/board/spec-cards.json` | 스펙 승인 카드 훅이 올린 카드의 기록. `{ <카드 id>: { sha, file, main } }` 이고 `sha` 는 올린 때의 스펙 내용 해시, `file` 은 스펙 절대경로, `main` 은 스펙이 속한 저장소의 main checkout 기준 절대경로다. 같은 내용을 다시 올리지 않는 데와, 스펙에 확인 줄이 생긴 열린 카드를 거두는 데 쓴다. 형식과 조건은 `skills/orch/scripts/lib/spec/spec-card-raise.ts` 머리 주석이 소유한다 | 명령이 지우지 않는다. 지우면 승인 파일에 남지 않은 판의 카드가 다시 올라올 수 있다 |
| `store/notes/from-workers-moves.json` | 옛 `handoff/` 를 옮긴 대응. `{ migratedAt, moves: [{ from, to, at, trashed? }] }` 이고 `from`, `to` 는 절대경로, 파일마다 한 줄이다. 휴지통으로 간 파일은 `to` 가 휴지통 경로이고 `trashed` 가 참이다. 옛 경로를 받은 명령이 새 경로를 알리는 데 쓴다. 형식은 `skills/orch/scripts/lib/cleanup/legacy-handoff.ts` 가 소유한다. 같은 이름 옆 `.lock` 을 잡고 임시 파일을 쓴 뒤 이름을 바꾼다 | `--apply` 정리가 끝에 `to` 가 없어진 항목을 지우고, 비면 파일을 지운다 |
| `store/notes/knowledge-harvest.json` | `from-workers/knowledge/` 지식 파일의 옮김 기록. `{ version: 1, files: { <knowledge/ 기준 상대경로>: { sha256, at, ids: [<후보 id>], none: <이유> \| null } } }`. `sha256` 은 표시한 순간의 파일 내용 지문이고, 지문이 지금 내용과 다르거나 기록이 없는 파일이 옮기지 않은 파일이다. `orch knowledge moved` 만 쓰고 `knowledge/.lock` 잠금 안에서 임시 파일 뒤 이름을 바꾼다. 형식은 `skills/orch/scripts/core/knowledge-harvest.ts`, 읽기와 쓰기는 `lib/records/knowledge-harvest.ts` 가 소유한다([지식 거두기](features/knowledge/knowledge-harvest/design.md#지식-파일-거두기)) | 명령이 지우지 않는다 |
| `store/notes/compact/<session_id>.json` | 압축 직전 훅이 남긴 압축 전 대화 기록 위치. `{ version: 1, session_id, transcript_path, trigger, size, at }` 이고 `size` 는 압축 때 파일 바이트 수(읽지 못하면 null)다. 압축 직후 훅이 같은 세션 id 로 읽어 지식 점검 안내에 보인다. 세션 id 가 영문, 숫자, `-`, `_` 만이 아니면 쓰지 않는다. 형식은 `skills/orch/scripts/lib/records/knowledge-harvest.ts` 가 소유한다 | 정기 정리가 `cleanup.state_days` 가 지난 기록을 옮긴다. 기록을 쓸 때도 수정 시각이 7일 지난 기록을 지운다 |
| `store/notes/from-workers-moved` | 옛 `handoff/` 를 한 번 옮겼다는 빈 표지. 있는데 옛 폴더가 다시 생기면 정리가 경고한다 | 명령이 지우지 않는다 |
| `night-log/<YYYY-MM-DD>.md` | 밤사이 기록 하나. 제목 줄 `# 밤사이 기록 <날짜>` 와 세 절 `## 대신 정한 결정`, `## 처리한 알림과 막힘`, `## 아침에 물을 것` 이 이 순서로 있고, 절 안은 `- HH:MM <한 줄 글>` 항목과 빈 줄만 있다. 날짜는 한국 시간 06시로 나누고 시각은 한국 시간이다. `orch night add` 만 쓰고, 쓰기 전에 꼴을 검사해 깨졌으면 쓰지 않는다. 형식은 `skills/orch/scripts/lib/records/night-log.ts` 가 소유한다 | `orch night morning` 이 처리를 마친 뒤 휴지통(`orch-cleanup-<날짜>/night-log/`)으로 옮긴다. 처리 전 기록과 깨진 기록은 정리가 옮기지 않는다 |
| `store/notes/night-log.json` | 아침 처리 진행 표시. `{ notifiedOn, loopNotifiedOn, pendingSummary: { dates, card } \| null, records: { <기록 날짜>: { summary: <요약 카드 id> \| null, asks: { <항목 해시 12자>: <질문 카드 id> } } } }`. `notifiedOn` 은 훅이 깨진 기록만 남았다고 알린 날짜, `loopNotifiedOn` 은 상주 루프가 `NIGHT-LOG` 를 보낸 날짜다. `pendingSummary` 는 요약 카드를 올리기 전에 적고 카드 id 를 기록마다 적은 뒤 지운다. 형식은 `skills/orch/scripts/lib/records/night-log.ts` 가 소유한다. 같은 이름 옆 `.lock` 을 잡고 임시 파일을 쓴 뒤 이름을 바꾼다 | 기록을 휴지통으로 옮길 때 그 날짜 항목을 지운다. 지우면 처리 중이던 기록의 카드를 같은 id 로 다시 찾고 요약 보고를 한 번 더 낸다 |
| `store/notes/knowledge.json` | `syncedOn` 은 마지막으로 회신을 읽은 묶음 날짜다. `days` 는 `<날짜>` 또는 `<날짜>-<순번>` 으로 찾으며, 날짜는 한국 시간 06시에 바뀐다. 묶음마다 후보별 사실 줄 수(`candidates`), 승인(`approved`), 최초 Run(`run`), 전송 ID와 요청 번호(`delivery`)를 기록한다. `snapshot` 은 본문 해시와 후보 범위이며, `bindings` 는 카드 버전을 확인본과 HTML 해시에 연결한다. `legacy` 는 갱신하기 전의 옛 첫 카드 범위를 보존한다. `pending` 은 승인 사용 직후의 복구 정보이고, `chatVersion` 은 채팅에서 확인한 카드 버전이다. 공개 전송은 `public`, 일반 전송은 `plain` 에 최초 목적지와 본문 정보를 고정한다. 요청 번호를 아직 반영하지 않았으면 `applied: false` 를 함께 쓰고, 후보 상태를 반영한 뒤 `true` 로 바꾼다. 이 칸이 없는 옛 요청은 기존 후보 상태를 유지한다. 실패 회신으로 다시 열린 후보는 `returned` 에 적는다. 읽기는 `knowledge-due.ts`, 쓰기는 `knowledge-state.ts` 가 맡으며 `knowledge/.lock` 을 쓴다 | 묶음 키의 날짜로 30일을 센다. 전송 재시도와 회신 대기 기록은 보존한다 |
| `store/notes/night-log-hook/<세션 id>` | 아침 안내 훅이 그 세션의 입력에 안내를 넣었다는 빈 표지. 수정 시각의 날짜(06시 기준)로 하루 한 번을 판정한다 | 정기 정리가 `cleanup.state_days` 가 지난 표지를 옮긴다 |
| `store/notes/board-tidy-hook/<세션 id>` | 같은 훅이 그 세션의 사용자 입력에 보드 정리 안내를 넣었다는 빈 표지. 판정은 위와 같다 | 정기 정리가 `cleanup.state_days` 가 지난 표지를 옮긴다 |
| `store/board/board-tidy.json` | 보드를 정리한 기록. `date`(정리한 날, 한국 시간 06시 기준), `finished`(거짓이면 다음 실행이 이어서 한다), `before`, `after`(끝나지 않은 항목 수), `synced`, `notices`(결과에 보인 글), `groups`(합치기와 닫기마다 `state`, 전 항목과 자리, 후 항목), `proposals`(답을 기다리는 묶음 제안의 번호, 새 제목, 항목 id, 이유), `answered`(오늘 제안에 답했다), `declined`(되돌렸거나 사용자가 고르지 않아 다시 합치지 않을 id 집합), `reopened`(되돌린 닫기의 내용 지문). 형식은 `skills/orch/scripts/lib/board/tidy-state.ts` 가 소유한다 | `groups` 와 `answered` 는 다음 날 정리가 비운다. `proposals` 는 답하면 비우고, 답하지 않으면 다음 날에도 남는다. `declined` 는 보드에 남은 id 가 둘보다 적으면, `reopened` 는 항목이 없어지면 지운다 |
| `store/notices/orphans.lock` | 루프와 수동 정리가 `orphans.json` 을 동시에 쓰지 않게 하는 잠금 | 판정이 끝나면 지운다 |
| `store/board/approvals.json.lock` | 승인 파일 잠금. [보드 쓰기 잠금](adr/029-board-write-lock.md)의 `withFileLock` 규약을 쓴다 | 쓰기를 끝내면 푼다. 30초 넘은 잠금은 넘겨받는다 |
| `store/board/handoffs/<인계 번호>.json` | 맥 사이 인계 기록 하나. `role`(send, receive), `state`(보내는 쪽 preparing, recorded, sent, done, 받는 쪽 registered, claimed, replied), `issue`, `item`(이 맥의 보드 항목 id), `peer`(`id`, `environment`, `coordinator`), `branch`, `commit`, `summary`, `messages`(처리한 Orca 메시지 id), `note`, `updatedAt`, `recordedAt`(기록을 처음 만든 시각), `auto`(상주 루프가 넘겼다), `retriedAt` 과 `noticedAt`(다시 보낸 시각, 무응답을 알린 시각), `returned`(받은 기록에서, 이 맥이 넘겼던 기능이 되돌아왔다), 가져오기 칸(보낸 기록의 `pullRequestedAt`, `pullRetriedAt`, `pullNoticedAt`, `pullSettledAt`, 받은 기록의 `pullRequestedAt`, `pullDoneAt`, `pullFailedReason`. 뜻은 [가져오기](features/orch/instance-distribution/design.md#가져오기)). 독립 검증 칸(보낸 기록의 `verificationTargets`(받은 맥에 맡긴 브랜치와 PR 번호. 이 맥은 그 브랜치의 검증 등록과 자동 머지를 하지 않는다), `messageVersion`(검증 기록을 넣어 보냈으면 2), `sentAt`(마지막으로 보낸 시각), 양쪽 기록의 `verifiedBranches`(검증 기록을 메시지에 넣은 브랜치)). `branch` 와 `commit` 이 빈 문자열이면 브랜치 없는 인계다. 형식은 `skills/orch/scripts/lib/distribution/handoff-records.ts` 가 소유한다. 같은 폴더의 `.lock` 을 잡고 옆 파일에 쓴 뒤 이름을 바꾼다 | 끝난 기록도 기한까지 남겨 같은 인계가 다시 와도 회신만 보낸다. 정기 정리가 넘김 장부의 줄이나 받은 보드 항목까지 끝나고 연결된 이슈도 닫히고 `cleanup.state_days` 가 지난 기록을 옮긴다. 인계 준비 표시(`preparing`)만 `orch board handoff <항목> --prepare --cancel` 로 지운다 |
| `store/board/handoffs/seen.json` | `orch board handoff --sync` 가 처리를 끝낸 인계 메시지와 질문 전달 메시지 id 목록 | 최근 1000개만 남긴다 |
| `store/board/relay/<질문 번호>.json` | 원격 인스턴스와 맥 사이 질문 하나의 기록. 번호는 `<받은 인계 번호>-q<순번>` 이다. `role`(원격 `ask`, 맥 `relay`), `handoff`, `issue`, `item`(원격만), `peer`(상대 id), `kind`(`decision`, `confirm`, `notice`), `rev`, `body`, `hash`, `title`(맥만, 이슈 제목), `worker`(`dispatch`, `message`), `state`(`open`, `answered`, `closed`), `answer`, `answerHash`, `answeredBy`, `answerType`, `followup`, `followupHash`, 질문, 답, 닫힘 알림의 송신 시각 칸(`sentAt`, `retriedAt`, `ackedAt`, `unreachableAt`, `answerSentAt`, `answerRetriedAt`, `answerAckedAt`, `answerNoticedAt`, `closedSentAt`, `closedRetriedAt`, `closedAckedAt`, `closedNoticedAt`, `closedBy`), `resendDue`, `card`, `run`, `stepMark`, `deliveredAt`, `blocked`(맥의 답이 비공개 낱말 검사에 걸린 횟수), `updatedAt`. 칸의 뜻은 [질문 기록](features/orch/instance-distribution/design.md#질문-기록)과 `skills/orch/scripts/lib/distribution/relay-records.ts` 머리 주석이 소유한다. `store/board/handoffs/.lock` 을 잡고 임시 파일을 쓴 뒤 이름을 바꾼다 | 원격 쪽은 보드 항목이 끝나거나 가져오기로 넘긴 뒤, 맥 쪽은 넘김 장부의 그 줄이 끝난 뒤 정기 정리가 `state_days` 로 옮긴다. 열린 질문은 옮기지 않는다 |
| `store/board/relay/notice.json` | 상주 루프가 답하지 않은 질문을 마지막으로 알린 주 Run(`{"run"}`). 주 Run 이 바뀌면 카드를 옮기고 다시 알린다 | 덮어쓴다 |
| `store/board/distribute.json` | 분배 단계가 저장소마다 기억하는 값. `configNote`(마지막으로 알린 분배 설정 문제), `ledger`(이 저장소가 줄을 다시 만든 넘김 장부의 id). 형식은 `skills/orch/scripts/lib/distribution/distribute.ts` 가 소유한다 | 지워도 된다. 지우면 같은 설정 문제를 한 번 더 알리고 장부의 줄을 다시 맞춘다 |
| `store/board/issues.json` | 보드 이슈 기록. `baseline` 은 저장소와 생성 범위별 기존 항목 목록, `items` 는 보드 항목별 연결과 상태, `closures` 는 이슈별 닫기와 완료 댓글 기록이다. 칸과 상태는 [기능 이슈 추적 설계의 이슈 기록](features/orch/issue-tracking/design.md#이슈-기록)과 `skills/orch/scripts/lib/board/issues.ts` 머리 주석이 소유한다. `store/board/handoffs/.lock` 을 잡고 임시 파일을 쓴 뒤 원래 파일 이름으로 바꾼다 | 닫은 기록도 보존해 재실행에서 중복 댓글과 닫기를 막는다 |
| `store/merge/auto-merge.json` | 상주 루프의 자동 머지 기록. `ready`(PR 번호에서 `{"head", "at"}` 로. 그 HEAD 에서 준비를 처음 본 시각), `tried`(`<PR>@<HEAD>` 에서 건 시각으로. 같은 HEAD 는 다시 걸지 않는다. 큐가 독립 검증 때문에 뺀 HEAD 는 검증이 풀리고 건 지 10분이 지나면 다시 걸고 시각을 바꾼다. 큐가 `QUEUE-DUP` 나 `QUEUE-CLAIM-FAIL` 로 걸지 못하고 끝났으면 그때 건 PR 의 항목을 지워 다시 건다), `clashes`(`<PR>@<HEAD>` 에서 알린 `MIGRATION-CLASH` 이유로), `unreviewed`(`<PR>@<HEAD>` 에서 `AUTO-MERGE-NO-REVIEW` 를 쓴 시각으로. 같은 HEAD 는 다시 알리지 않는다), `blocked`(PR 번호에서 `{"head", "since", "fired"}` 로), `localWork`(PR 번호에서 `AUTO-MERGE-LOCAL-WORK` 를 알린 시각으로. 로컬 변경이 없어지면 지운다. 옛 기록에는 없다), `queue`(루프가 건 큐 하나. `{"pid", "log", "run", "prs", "at", "announced"}` 또는 null. `announced` 가 false 면 시작 알림을 다시 보낸다. 옛 기록에는 없다. `log` 는 아래 `store/merge/auto-merge/` 의 파일이다), `joins`(그 큐가 도는 동안 넘긴 PR 마다 `{"pid", "log", "run", "pr", "head", "at"}`. `pid` 는 `merge-with-finish --join` 프로세스다. 옛 기록에는 없다). 틱 자식이 옆 파일에 쓰고 rename 한다 | 닫히거나 머지된 PR 의 항목은 틱이 뺀다. `blocked` 는 그 틱의 걸 후보에서 빠진 PR 의 항목도 지운다. `queue` 는 그 pid 가 끝난 것을 본 틱이 `AUTO-MERGE-END` 를 쓰고 비운다. `joins` 의 항목도 그 pid 가 끝난 것을 본 틱이 `AUTO-MERGE-END` 를 쓰고 지운다. 머지하지 못했으면 그 PR 의 `tried` 도 지운다 |
| `store/merge/hook-update-limit.json` | before-merge 핸들러의 base 합치기 요청이 한도를 넘어 머지 큐가 보류한 PR. PR 번호에서 `{"head", "at", "reason"}` 로 간다(보류할 때의 HEAD, 시각, 핸들러의 마지막 이유). 누가 큐를 걸었든 머지 큐가 쓰고, 상주 루프가 자동 머지와 최신화 판정에 읽기만 한다. head 가 지금 HEAD 와 다르면 새 push 로 보고 무시한다. 형식은 `lib/queue/hook-update-limit.ts` 가 소유한다 | 머지 큐가 그 PR 을 머지하면 항목을 지운다. 닫힌 PR 의 항목은 남는다. 한도 보류는 드물고 항목이 작아 정리 규칙을 두지 않는다 |
| `store/merge/verifications/<키>.json` | 독립 검증 기록. HEAD 브랜치마다 파일 하나이고 `<키>` 는 브랜치 이름의 SHA-256 앞 32자리다. `{ version: 1, branch, events }` 이며 사건은 끝에만 추가한다. 이미 적은 사건은 비어 있던 PR 번호(`pr: null`)를 채울 때만 고친다. 사건의 종류(`request`, `assign`, `result`, `stopped`, `cancel`, `choice`, `merge`)와 칸은 `skills/orch/scripts/core/verification.ts` 가 소유하고(`assign` 의 `ended: true` 는 끝난 dispatch 의 터미널에 다시 맡겼다는 뜻이다), 상태는 저장하지 않고 사건에서 계산한다. 파일이 없으면 기록이 없는 것이고, 깨졌거나 읽지 못하면 그 PR 의 머지를 막는다. 쓰기는 `lib/verification/store.ts` 만 하고 `<파일>.lock` 을 잡는다. 머지 큐는 같은 잠금 안에서 기록을 다시 읽고 `merge` 사건을 쓴 뒤 머지한다. 원본을 여기 둔 이유는 [ADR-051](adr/051-verification-record-source.md) | 정기 정리가 파일에 든 PR 이 모두 MERGED 이고 기한이 지난 기록을 휴지통으로 옮긴다. 기한은 `merge` 사건만 있으면 `cleanup.state_days`, 검증 사건이 하나라도 있으면 30일이다. 머지 없이 닫은 PR 과 PR 에 연결하지 못한 사건이 있는 기록은 남긴다 |
| `store/merge/verification-holds.json` | 머지 큐가 독립 검증이나 로컬에서 고치는 중인 변경 때문에 뺀 PR. PR 번호에서 `{"head", "at", "reason"}` 로 간다(뺄 때의 HEAD, 시각, 이유). 앞 PR 이 이 이유로 빠져 건너뛴 묶음의 뒤 PR 도 적는다. 상주 루프가 같은 HEAD 를 자동 머지에 다시 걸지 정할 때 읽기만 한다. 없거나 깨졌으면 빈 기록으로 보고 다시 걸지 않는다. 형식은 `lib/verification/holds.ts` 가 소유한다 | 머지 큐가 그 PR 을 머지하면 항목을 지운다. 닫힌 PR 의 항목은 남는다. 항목이 작아 정리 규칙을 두지 않는다 |
| `store/notices/verification-notices.json` | 상주 루프가 보낸 독립 검증 보류 알림과 선택 알림. `sent` 는 `<PR>@<HEAD>@<검증 번호>@<이유 종류>` 에서 `VERIFICATION-HOLD` 를, `<PR>@choice` 에서 `VERIFICATION-CHOICE-MISSING` 을 보낸 시각(ISO)으로 간다. 전송에 성공한 뒤에만 적어, 실패하면 다음 틱이 다시 보낸다. `merged` 는 GitHub 에서 머지된 것을 확인한 앞 PR 번호다. 같은 PR 을 틱마다 다시 조회하지 않는 데 쓴다. 없거나 깨졌으면 빈 기록이고 같은 알림이 한 번 더 간다. 형식은 `loop/steps/verification.ts` 가 소유한다 | 틱이 열려 있지 않은 PR 의 `sent` 와, 더 쓰지 않는 `merged` 를 뺀다 |
| `store/merge/queue-turn/<pid>.json` | 머지 큐 하나의 차례 기록. `pid`, `prs`(남은 PR. 차례 PR 이 맨 앞이다), `pr`(차례 PR 또는 null), `phase`(단계 이름. 끝나면 `끝`), `since`(그 단계를 시작한 시각), `held`(이번 실행에서 뺀 PR 과 이유 `[{"pr", "reason"}]`), `waiting`(GitHub API 한도를 기다리는 동안만 있다. 이대로 끝나면 `held` 와 함께 알릴 PR 과 이유), `run`(실행 당시 정리 인자의 Run), `verification`(1 이면 독립 검증 보류를 지키는 큐다. 옛 버전의 큐가 쓴 기록에는 없다). `run` 은 옛 기록과 Run 없이 띄운 큐에 없고, 읽는 쪽은 필드가 없으면 그 큐가 어느 Run 의 것인지 확인하지 못한 기록으로 본다. 누가 큐를 걸었든 머지 큐가 쓴다. 상주 루프가 `AUTO-MERGE-HELD`, `QUEUE-DROPPED` 줄과 최신화 판정에 읽는다. 형식과 단계 이름은 `lib/queue/queue-turn.ts` 가 소유한다 | 머지 큐는 지우지 않는다. pid 의 명령줄이 머지 큐가 아니게 된 뒤의 틱이 `held` 를 루프 로그에 옮기고 지운다 |
| `store/merge/queue-turn/after-queue.json` | 머지했거나 머지를 요청했지만 after-queue 가 끝나지 않은 PR. `[{"pr", "base", "kind", "stage"}]` 이고 `kind` 는 `code`, `docs`, `stage` 는 `asked`(머지를 요청했다), `merged`(머지를 확인했다), `started`(핸들러를 부르기 시작했다)다. after-queue 핸들러가 있을 때만 큐 잠금을 쥔 머지 큐가 쓴다. 다음 큐가 `merged` 와 머지가 확인된 `asked` 를 이어서 하고, `started` 는 두 번 돌 수 있어 경고만 낸다. 깨졌거나 모르는 값이 들었으면 한 번 알리고 옆의 `after-queue.json.broken-<시각>` 으로 옮긴 뒤 빈 기록으로 시작한다. 형식은 `skills/orch/scripts/queue/steps/pending.ts` 머리 주석이 소유한다 | after-queue 가 끝나거나, 머지되지 않은 것을 확인하거나, `started` 를 알리면 그 PR 을 뺀다. 남은 PR 이 없으면 파일을 지운다. 옮긴 깨진 파일은 명령이 지우지 않는다 |
| `store/workers/dispatch-links.jsonl` | worker 를 이어 띄우거나 다른 Run 으로 옮겨 dispatch 가 바뀐 기록. 한 줄이 `{"at", "before", "after"}` 다. 여러 저장소가 보드를 함께 쓸 때 바뀐 worker 줄이 이 저장소의 것인지 정하는 데 읽는다. 없으면 빈 기록으로 보고, 손상된 줄은 건너뛴다. 형식은 `lib/board/dispatch-links.ts` 가 소유한다 | 정리하지 않는다. 지우면 이어 띄운 항목이 배포 반영에서 빠질 수 있다 |
| `store/merge/queue-join/<merge-with-finish pid>/<PR>.json` | 도는 머지 큐에 넘긴 PR 하나. `pr`, `item`(머지 큐 인자), `head`(넘길 때의 HEAD), `run`, `last`, `pid`(넘긴 프로세스), `at`, `status`(`pending`, `merged`, `declined`, `held`), `reason`. 직접 건 큐가 넘기면 결과를 한 번 더 적을 `reply` 도 있고, 큐가 결과와 함께 `ran`, `retry`, `conflict`, `notifyFailed` 를 적을 수 있다. 더한 칸은 없어도 읽는다. `--join` 이나 잠금을 기다리는 직접 건 큐가 쓰고 도는 머지 큐가 결과를 적는다. 같은 폴더의 `queue.json` 은 그 큐의 `pid`, `identity`, `run`, `terms`(판정과 머지 설정)이고, `reply.json` 은 그 큐가 다른 큐에 넘긴 PR 의 결과다. 형식은 `queue/steps/join.ts` 와 `queue/steps/handover.ts` 가 소유한다 | 큐를 띄운 `merge-with-finish` 가 큐가 끝나면 폴더째 지운다 |
| `store/merge/auto-merge/<YYYYMMDDTHHMMSSZ>.log` | 루프가 건 `merge-with-finish` 의 출력. 넘김(`--join`)의 출력은 `<YYYYMMDDTHHMMSSZ>-join-<PR>.log` 다. 머지 큐 로그 폴더(`queue/`)에 두지 않는 것은 정리가 끝난 큐 로그를 휴지통으로 옮겨 루프가 끝 줄을 읽기 전에 사라지기 때문이다 | 마지막으로 바뀐 지 7일이 넘은 로그를 자동 머지 단계가 지운다. `queue` 기록이 가리키는 로그는 남긴다 |
| `store/merge/external-prs.json` | 상주 루프의 외부 PR 감시 기록. `prs`(PR 번호에서 `{"head", "updated_at", "reply_at"}` 로). `head` 는 마지막으로 알린 head SHA, `updated_at` 은 답글을 마지막으로 확인한 PR 의 updatedAt, `reply_at` 은 알린 작성자 답글 가운데 마지막 시각(없으면 null)이다. 틱 자식이 옆 파일에 쓰고 rename 한다 | 머지됐거나 닫혔거나 감시 대상에서 빠진 PR 의 항목은 틱이 뺀다. 알리지 못한 변화는 기록에 반영하지 않아 다음 틱이 다시 알린다 |
| `store/merge/bot-prs.json` | 상주 루프의 봇 PR 기록. `entries`(`<PR>@<HEAD>` 에서 `{"pid", "log", "at", "end", "announced"}` 로). `end` 는 큐가 도는 동안 null, 머지했으면 `merged`, 머지 전 검사가 막았으면 알린 보류 이유다. `announced` 가 false 면 `BOT-PR-QUEUED` 를 다시 보낸다. 틱 자식이 옆 파일에 쓰고 rename 한다 | 머지됐거나 닫혔거나 HEAD 가 바뀐 PR 의 항목은 틱이 뺀다. 큐가 `QUEUE-DUP` 나 `QUEUE-CLAIM-FAIL` 로 걸지 못하고 끝났으면 항목을 지워 다음 틱에 다시 본다 |
| `store/merge/bot-prs/<YYYYMMDDTHHMMSSZ>.log` | 봇 PR 단계가 띄운 `merge-with-finish` 의 출력 | 정기 정리가 `store/merge/auto-merge/` 와 같은 기한으로, 그 PR 이 닫힌 로그만 휴지통으로 옮긴다 |
| `store/board/board-unmatched.json` | 못 맞춘 머지 기록. `{"items":{"<항목 id>":{"<PR 번호>":{"at":"<ISO 시각>","notified":null}}}}`. 성공한 알림 뒤 `notified` 에 ISO 시각을 쓴다. 읽기와 갱신을 파일 옆 잠금으로 보호한다. 전송은 별도 `board-unmatched.json.notify.lock` 으로 직렬화해 기록 쓰기를 막지 않는다. 같은 항목, PR 을 다시 기록해도 전송 시각은 보존한다 | 보드 동기화가 항목 없음, 남은 단계 없음, 해당 PR 의 끝난 줄 끝 꼬리표, 항목에서 제외한 PR(`board-follow.json` 의 `ignored`)을 확인하면 지운다. `orch board ignore` 는 그 항목과 PR 의 기록을 바로 지운다. 조회 실패는 보존한다 |
| `store/board/board-follow.json` | 다른 세션 PR 연결 기록. `cursor` 는 마지막으로 본 커밋 또는 null, `since` 는 항목 id 에서 루프가 처음 본 시각, `prs` 는 항목 id 와 PR 번호에서 기록으로 간다. 기록은 `state`(`pending`, `held`, `skipped`, `ignored`, `linked`), `mergedAt`, `stages`, `notified` 를 두고, 보류는 `reason` 과 `stage`, 거절은 `detail` 을 더 둔다. 파일 옆 잠금 안에서 읽고 rename 으로 쓴다. 형식은 `skills/orch/scripts/lib/board/board-follow-state.ts` 머리 주석이 소유한다 | 보드에 없는 항목의 기록은 쓸 때 지운다 |
| `store/board/board-checks.json` | 배포 뒤 확인의 실행 상태. 최상위는 `checks` 객체이고 열쇠는 `<보드 실경로>#<항목>#<attachedAt>` 이다. 단계 번호는 열쇠에 없다. 값은 `deployedAt`, `lastRunAt`, `lastCode`, `lastOutput`, `refused`, `notified`, `stopped`, `passed`, `followup`(`pending`, `done`, 또는 null)이다. 형식은 `skills/orch/scripts/lib/advance/step-checks.ts` 머리 주석이 소유한다 | 보드에 없는 정의의 기록은 쓸 때 지운다 |
| `store/loop/loop.log` | 상주 루프의 출력 | 1MB 를 넘으면 `loop.log.1` 로 돌리고 하나만 남긴다 |
| `store/loop/movement.json` | 상주 루프의 움직임 확인 기록. `screens`(dispatch 에서 `{"hash", "changedAt"}` 로. 화면 끝 줄의 hash 와 그 hash 를 처음 본 시각(ms)), `workers`(dispatch 에서 알린 `{"run", "reason", "movedAt"}` 로. idle 은 `nudged`, `fired` 참거짓을 더 둔다. 없으면 이미 알린 옛 기록이다), `stages`(보드 항목 id 에서 `{"step", "since", "fired"}` 로), `idleItems`(보드 항목 id 에서 `{"since", "fired"}` 로) | 틱 자식이 옆 파일에 쓴 뒤 rename 한다. 열린 dispatch 가 아닌 화면 기록과 지금 멈추지 않은 알림 기록은 그 틱에 지운다. `stalled-workers` 와 work-board 의 `bin/worker-marks.ts` 는 `screens` 만 읽는다. 형식은 `lib/advance/movement.ts` 머리 주석이 소유한다 |
| `store/board/requests/seq.json` | 다음 요청 번호(`next`) | 파일 옆 잠금에서 번호를 할당한다. 연동 전송은 같은 잠금에서 기존 식별자를 확인하고 원본을 만든다 |
| `store/board/requests/R<n>.json` | 이 저장소가 받은 요청 하나. `id`, `number`, `repo`(받는 저장소), `title`, `body`, `state`(sent, accepted, held, rejected, done, failed), `reason`, `from`(`repo`, `run`, `terminal`. Run 없이 보낸 요청은 `run` 이 null 이다. 연동 요청은 호출에서 `--run` 을 생략하면 셸의 Run과 관계없이 null로 기록한다), `to_run`, `created_at`, `updated_at`, `ack_notice_at`, `board`(`to`, `from` 보드 항목 id. 새 id 는 `req-<받는 저장소 이름>-<n>`, 같은 보드면 `from` 은 null, `pending` 은 아직 보드에 반영하지 못한 쪽. 옛 기록은 `req-<n>` 과 생략된 `pending` 을 허용한다), `history`(`at`, `state`, `reason`, `run`), `pending_done`(보내지 못한 자동 완료 또는 null). 연동 요청은 `delivery_id`, `delivery_state`(pending, delivered), `pending_replies`(아직 보내지 못한 답 이력)를 기록한다. 받는 저장소, `from.repo`, `from.run`(null 포함), `delivery_id`로 같은 전송을 찾는다. `from.run`이 null이면 송신 쪽 알림을 대기에 넣지 않는다. 기존 요청도 알림이 시간 초과되거나 영수증 id가 없으면 `delivery_id` 없이 `delivery_state`를 pending으로 남긴다. 루프가 전달을 확인하면 그 칸을 지운다. 전송 ID 가 `knowledge-public-` 으로 시작하는 공개 지식 요청은 보드 항목과 받는 메인 알림 없이 전달로 적고, 받는 메인의 공개 처리가 후보마다 결과를 정한 뒤 `result.summary` 에 `<후보 id>\t<넘김 \| 뺌 \| 미반영>\t<PR 주소나 이유>` 줄로 한 번 답한다. `finish-pr` 은 이 요청을 닫지 않는다. `response_version`은 공개 응답이 바뀌면 올리며, 생략된 버전은 1로 읽는다. `issue` 는 그 요청으로 올린 기능 항목의 GitHub 이슈 주소이고 요청 조회와 응답이 보인다([기능 이슈 추적](features/orch/issue-tracking/design.md#요청-연결)). `knowledge` 는 done, failed 로 닫을 때 고정한 지식 후보 절의 `lines`(문자열 목록)와 `at`(고정한 시각)이고, 같은 절이 `result.summary` 끝에 붙는다([지식 거두기](features/knowledge/knowledge-harvest/design.md)) | `orch request` 명령, `finish-pr`의 자동 완료, 루프의 알림과 보드 복구가 `R<n>.json.lock` 파일 잠금 안에서 다시 읽고 쓴다. 보낸 저장소에는 기록이 없고 보드 항목만 있다([ADR-035](adr/035-orch-main-coordinator.md)) |
| 요청 결과와 범위 | 같은 요청 파일의 `result`에는 `merged_prs`, `deployment`, `summary`를 둔다. `pr_evidence`는 PR별 `url`, `merge_commit`, `deployment`, `deploy_commit`과 실패하거나 시간이 지나면 `deploy_verdict`를 갖는다. 범위는 `scope_version`, `scope_body`, `scope_proposals`, `applied_scope_version`으로 기록하며 `pending_scope_notices`는 알림을 다시 보낼 쪽이다 | 옛 파일은 결과 없이 최초 범위로 읽는다. 범위와 결과의 조회 형식은 [요청 응답](#요청-응답)을 따른다 |
| `store/board/requests/closed.json` | 정기 정리가 옮긴 끝난 요청의 보관본. `R<n>` 에서 요청 기록 전체로 간다 | 정기 정리가 `cleanup.state_days` 가 지난 요청을 여기 적은 뒤 `R<n>.json` 을 휴지통으로 옮긴다. 번호와 전송 식별자로 찾는 조회와 늦은 답은 원본이 없으면 이 파일을 읽고, 요청 목록에는 나오지 않는다. 지우지 않는다 |
| `store/board/requests/closing/R<n>/` | 요청의 외부 완료 후크부터 최종 저장까지 마무리 프로세스가 보유한다 | 같은 요청을 끝내거나 새 범위를 수락하는 명령이 겹치면 현재 마무리가 끝날 때까지 미룬다. 프로세스가 종료되면 다음 명령에서 회수한다 |
| `store/records/limit-cycles.json` | 한도 판독 값을 초기화 주기마다 쌓은 기록. 열쇠 `<제공자>\t<계정 id>\t<한도 id>\t<초기화 시각을 시 단위로 반올림한 ISO>` 에서 `{"provider", "account", "limit", "label", "max_used", "first_at", "last_at", "resets_at"}` 로 간다. 띄우기와 상주 루프(30분마다)가 파일 옆 잠금 안에서 읽고 rename 으로 쓴다. 같은 열쇠는 큰 값만 남긴다. 대시보드 개요의 계정 한도 카드는 여러 저장소의 기록을 열쇠마다 합쳐 현재 주기의 사용률을 표시한다. 형식은 `skills/orch/scripts/lib/usage/limit-cycles.ts` 머리 주석이 소유한다 | 지우지 않는다(model-measurement 스펙 DECISION7). 주기 하나에 한 항목이라 작다 |
| `store/records/codex-token-factor.json` | 옛 Codex 실측 기록의 토큰을 나눌 홈 중복 수 `{"factor", "measured_at"}`. 처음 읽을 때 한 번 재고 바꾸지 않는다. 형식은 `skills/orch/scripts/lib/usage/codex-token-factor.ts` 머리 주석이 소유한다 | 지우지 않는다. 지우면 다음 읽기가 그때 홈 수로 다시 재어 옛 기록의 보정 값이 바뀔 수 있다 |
| `store/records/local-checks.jsonl` | 무거운 검사 대기열(`orch slot heavy`)이 맥에서 돈 실행 한 번. 한 줄 `{"at", "worktree", "branch", "ran_sec", "waited_sec", "code", "lane"}`. `lane` 은 선 줄(`short`, `long`)이고 맥 공용 대기열에서만 남는다. 원격 실행과 대기열 안에서 다시 부른 실행(`HEAVY_SLOT_HELD`), orch 루트의 `state/` 가 없는 저장소는 남기지 않는다. 로컬 대시보드의 토큰 절약 진단이 작업 브랜치로 맞춰 읽는다. 형식은 `skills/orch/scripts/slot/heavy-slot.ts` 의 `recordLocalCheck` 주석이 소유한다 | 지우지 않는다(model-measurement 스펙 DECISION7) |
| `store/records/limit-stops.jsonl` | 상주 루프가 사용 한도 알림(`WORKER-LIMITED`)을 낸 dispatch. 한 줄 `{"at", "dispatch", "provider"}`. 로컬 대시보드의 토큰 절약 진단이 읽는다. 형식은 `skills/orch/scripts/loop/steps/stalls.ts` 의 `recordLimitStop` 주석이 소유한다 | 지우지 않는다 |
| `store/records/account-switches.jsonl` | 이어 띄우기(`orch worker resume`)로 계정이 바뀐 때. 한 줄 `{"at", "dispatch", "from", "worktree", "account"}`. `dispatch` 는 새 dispatch, `from` 은 옛 dispatch 다. 실측 기록이 같은 워크트리와 시각으로 dispatch 의 `accounts` 에 옮긴다. 형식은 `skills/orch/scripts/lib/usage/account-switches.ts` 머리 주석이 소유한다 | 지우지 않는다 |
| `feedback/<slug>.md` | 스킬 개선 후보 하나. `orch feedback add` 가 만들고 `orch feedback set` 이 상태를 고친다. 칸과 순서는 `skills/orch/scripts/lib/records/feedback.ts` 의 `FIELDS` 가 소유한다. 상태 `보류(이유)` 는 옛 파일에서 읽기만 하고 새로 쓰지 않는다 | `orch feedback notify` 가 반영, 기각 결과를 원래 저장소에 알린 뒤 휴지통(`~/.Trash/orch-feedback/`)으로 옮긴다. 대상이 `이 저장소` 인 후보는 기각했거나 채택한 PR 이 머지됐으면 `orch cleanup sweep` 이 같은 휴지통으로 옮긴다 |
| `store/notes/feedback-board-cache.json` | 보드의 `f` 개수가 읽는 마지막 `orch feedback collect` 결과. `at`(ms)과 보낼 알림 항목(`repo`, `slug`, `status`) 목록이다. 형식은 `lib/records/feedback-loop.ts` 가 소유한다 | collect 와 notify 가 덮어쓴다. 30분이 지난 값은 보드가 세지 않는다 |
| `peer-boundary.json` | 두 맥 협업과 분배에서 이 저장소가 등록한 상대 목록. 옛 이름 `multi-mac.json` 은 새 이름이 없을 때만 읽는다. `{"version": 1, "peers": [{"id", "environment", "coordinator"}]}`. 상대 하나만 적은 옛 꼴 `"peer": {...}` 는 한 개짜리 목록으로 읽는다. 같은 `id` 를 두 번 적지 않는다. `id` 는 상대 맥의 안정 환경 id, `environment` 는 지금 Orca 환경 이름, `coordinator` 는 상대 코디네이터 주소다. 세 값은 아래 머신 정책 `peer-boundary.json` 의 허용 값에서 고른다. 머신 정책이 `match: "environment"` 로 둔 상대의 `coordinator` 는 그 상대가 보낸 `[orch 주소 변경]` 메시지를 받은 `orch board handoff --sync` 가 새 값으로 바꾼다. 두 맥 경계 훅과 orca 래퍼가 읽는다. 검사는 `skills/orch/scripts/lib/distribution/multi-mac-policy.ts` 가 소유한다 | 코디네이터가 상대를 바꿀 때 고친다. 주소 변경을 받은 `--sync` 는 `coordinator` 만 바꾼다. 명령이 지우지 않는다 |
| `knowledge/<적은 날>-<해시>.md` | 지식 후보 하나. `orch knowledge add` 가 만들거나 같은 후보에 사실 줄을 더하고 `orch knowledge set` 이 상태를 고친다. 형식과 상태 전이는 `core/knowledge.ts` 와 `knowledge/knowledge-candidates.ts` 머리 주석이, 적는 기준은 `orch knowledge add --help` 가 소유한다. 고치는 길은 모두 `knowledge/.lock` 잠금 안에서 쓴다 | 명령이 지우지 않는다 |
| `data/knowledge-public-repo/store.json` | 받는 fos-skills 메인의 공개 지식 처리 기록. 송신 저장소와 후보 id 로 찾는 후보별 결과, 묶음별 원고(버전, 해시, 기준 커밋, 사람 확인, 카드 버전과 미리보기 해시), 게시(브랜치, 커밋, PR, 상태), 요청별 회신 여부를 담는다. 형식과 잠금은 `skills/orch/scripts/lib/records/knowledge-public-store.ts` 머리 주석이 소유한다. 같은 폴더의 `cache.git` 은 검색과 아침 묶음이 원격 기본 브랜치를 받아 두는 bare 저장소다 | 명령이 지우지 않는다. 재전송을 앞 처리로 이어 가려고 종결한 후보도 남긴다 |
| `study/<slug>.md` | 공부 후보 하나. `orch study add` 가 만들고 `orch study set` 이 상태를 고친다. 형식과 상태 전이는 `lib/records/study.ts` 머리 주석이 소유한다. `add`, `set`, `migrate` 는 `study/.lock` 잠금 안에서 읽고 쓴다 | 명령이 지우지 않는다 |

### 열린 PR 상한이 세는 작업

설정 `pipeline.max_open_prs` 가 1 이상이면 새 작업을 시작하기 전에 아래 세 가지를 더해 상한과 비교해요. 합이 상한 이상이면 그 작업은 대기 목록에서 기다려요.

- 열린 내 PR. draft 도 세고, 내 PR 의 기준은 설정 `pipeline.authors` 예요.
- 시작했지만 그 브랜치의 PR 이 아직 없는 작업. 브랜치가 같으면 하나로 세요.
  - `queue/open-pr-starts.json` 에 있고 프로세스가 살아 있는 띄우기
  - 띄운 기록이 있고 dispatch 가 살아 있는 worker. PR 을 여는 작업인지는 띄운 기록 `launched-workers/<dispatch>.json` 의 `opens_pr` 로 보고, PR 을 열지 않는 작업, 리뷰, 검증은 빼요. 이 칸이 없는 옛 기록과 후속 지시의 기록은 지시서로 추정해요.
  - 클라우드에서 시작 중이거나 도는 작업
- 먼저 등록해 차례를 기다리는 새 작업. 다시 시도할 시각이 되지 않았거나, 클라우드에서만 시작하는데 지금 시작할 수 없는 항목은 빼요.

수는 대기 목록 잠금 안에서 세요. 맥과 클라우드가 거의 동시에 시작해도 마지막 자리는 하나만 받아요. PR 이 머지된 뒤 정리를 기다리는 worker 는 dispatch 가 끝날 때까지 세요.

아래 띄우기는 상한을 보지 않아요.

- 있는 브랜치나 PR 을 이어 고치는 띄우기: `--resume-remote`, `--worktree`, `--task`, `--retry-of`, `--continued-from`, 기존 터미널에 붙이는 지시, 끊긴 worker 이어 띄우기
- `kind` 가 `work` 가 아닌 지시서
- `--open-pr-ack "<이유>"` 를 준 띄우기. 이유는 띄운 기록과 이력의 `open_pr_ack` 에 남아요.
- 원격 실행 환경에 띄우는 작업. 이 저장소의 대기 목록을 거치지 않아요.

열린 PR 수를 읽지 못하면 막지 않아요.

### 작업 최초 배정과 종료 PR 관측

- `store/workers/work-assignments.json`은 저장소 안의 최초 배정을 배열로 보존해요. 브랜치와 정규화한 지시서 경로, 보드 항목과 단계 또는 PR 행이 동일한 요청을 식별해요. `work_id`, `first_requested_at`, 시작을 확인했을 때의 `first_started_at`과 `first_dispatch`, 모델 선택 표의 `task_row`, Orca Task와 dispatch 연결을 남겨요.
- 선택 필드 `allocation`은 처음 시작을 요청하기 전에 기본 조합 `default`, 최초 선택 `selected`, 사유 `reason`을 저장해요. 시작이 거절되거나 설정이 바뀌어도 같은 작업의 배정을 보존해요. 실제 실행 조합은 실행 기록의 `effective`에 둬요.
  - `kind: weighted`는 작업에 적용한 후보별 비율 `shares`와 스냅샷 행의 `policy_version`을 담아요. 사유는 `explore`, `ranked`, `unranked_default`예요. 제약을 적용해 비율을 다시 계산했으면 `reason: filtered`와 계산 근거 `basis`를 남겨요.
  - `kind: default`는 기존 모델 선택을 사용해요. 사유는 `explicit_selection`, `remote_account`, `policy_unavailable`, `default_not_allowed`, `input_unverified` 중 하나예요. 스냅샷 행의 버전이 없으면 `policy_version`은 `null`이에요.
  - 옛 기록의 `default`와 `challenger`는 숫자 `policy_version`과 `approval_version`을 그대로 읽어요. 더 오래된 기록은 `allocation`이 없을 수 있어요.
- 띄우기 이력과 종료 PR의 `work_id`로 최초 배정을 찾아요. 띄우기 이력의 `effective.requested`는 지시서와 대조한 요청 조합이에요. 적용된 한도와 훅 대체는 `effective.candidateOverride`에서 출발 조합까지 확인할 수 있어요. `effective.selection_changes`는 실행 조합이 바뀐 이유 목록이에요. 배정 기록은 있지만 실제 모델을 확인하지 못한 실행에는 `effective.model_unverified`를 남겨 모델별 실측과 비용 계산에 요청 모델이 들어가는 것을 막아요.
- `GET /api/tasks/log`에 저장소와 작업 카드의 키를 주면 기존 처리 단계와 함께 최초 `allocation`과 시도별 `executions[].selection_changes`를 조회할 수 있어요. 최초 선택과 실제 모델 및 비용을 같은 상세에서 비교할 수 있어요. 진행 중에는 최초 배정 파일을 읽고, 종료 뒤에는 종료 PR에 복사한 값을 읽어요. 배정과 변경 사유는 기록이 있을 때 응답에 포함해요.
- 띄우기 직전 배정과 시작 소유권을 `work-assignments.lock` 안에서 확보하고 파일을 원자적으로 교체해요. Orca 호출 동안에는 파일 잠금을 풀어요. 시작 여부가 불명확하면 `pending`을 유지해 동시 시작을 막아요. 대기열 복구가 같은 워크트리에서 새로운 실행을 확인하면 시작 기록을 이어 써요. 첫 화면에서 기다리거나 시작 확인이 늦으면 Orca 실행 영수증을 `pending`에 남겨요. 상주 루프는 대기열이 비어 있어도 해당 Task와 dispatch가 실제로 일을 시작했는지 확인해 기록을 보강해요. Orca가 Task 생성 전에 시작을 거절했거나 실행이 실패 또는 취소로 끝난 것이 확인되면 보류를 해제해요. 시작을 확인하지 못했으면 시작 시각을 비워 둬요. 재시도와 이어 맡기기는 `store/records/launch-history.jsonl`에 같은 `work_id`를 남겨요. 기록이 없거나 시작을 확인하지 못한 경우에는 당시 크기를 확정하지 않아요.
- `input_size`는 규칙 버전, `todo_count`, `owned_file_count`, `planned_file_count`, `bucket`을 담아요. 출처에는 지시서와 확인한 계획 파일의 경로와 내용 해시를 써요. 수를 확인할 수 없는 항목은 `null`이고 `reason`에 근거가 빠진 까닭을 적어요. 계획이 없는 경우에는 `plan_linked: false`를 써요. `0`은 빈 목록을 확인한 값이에요.
- `store/records/routing-log.jsonl`의 종료 PR에는 확인한 최초 배정의 `work_id`와 `input_size`를 더해요. 기존 `size`는 실제 PR 변경량이에요. 옛 이력은 최초 dispatch에 연결된 문서 버전이나 같은 규칙의 초기 집계가 있을 때 읽는 단계에서 복원해요. 문서 버전은 커밋 SHA와 경로 또는 보존 문서의 내용 해시와 경로로 확인해요.
- `dispatches[]`의 `models`는 그 worker 본체 세션이 실제로 응답한 모델 id 목록이고, `model_tokens`는 하위 에이전트를 포함한 모델별 토큰이에요. 비용은 `model_tokens`가 있으면 모델마다 단가를 곱해 더해요. `models`가 둘 이상인 PR은 모델 비교 집계에서 빼요. 옛 기록에는 두 칸이 없고 `effective.modelId`나 `model` 하나로 읽어요.
- `ci_failures`는 완전히 조회한 CI 실패 시도 수예요. `redispatched`는 확인된 같은 작업의 시작이 두 번 이상이면 참이에요. `human_questions`는 원 질문을 메시지 ID와 스레드로 중복 없이 세어요. 조회나 계보가 불완전하면 `null`이에요. `review_observations`의 각 리뷰는 출처, 시각, 지적 수, 제공자와 실제 작업 모델 제공자의 비교 결과를 담아요. 제공자를 확인할 수 없으면 비교 결과는 `unknown`이에요. 이 칸들은 옛 기록에서 생략될 수 있어요.
- 머지 PR에는 머지 SHA(`merge_sha`)와 `follow_up`을 둘 수 있어요. `follow_up`은 `state`, 마지막 조회 시각 `checked_at`(조회 전에는 `null`), 후속 PR 번호 배열 `prs`를 담고, 선택 칸 `final_reason`을 둘 수 있어요. 14일이 지나기 전에는 `observing`, 조회 범위가 부족하면 `unavailable`, 전체 기간을 확인하면 `complete`예요. `complete`의 빈 배열은 후속 수정이 없다는 뜻이에요. 상주 수집기는 원 PR의 저장소와 번호, 머지 SHA와 조회 시각을 대조하고 `routing-log.lock` 안에서 이 두 칸만 갱신해요. `final_reason`이 `listing_range`면 14일이 지났고 닫힌 PR 목록의 페이지 한도가 머지 시각까지 이르지 못해 다시 조회하지 않는다는 뜻이에요. `state`는 `unavailable`이라 후속 수정이 있었는지 없었는지로 세지 않아요. 한도, 네트워크, 권한 같은 조회 실패에는 이 칸을 쓰지 않아요. 끝나지 않은 기록은 한 시간 간격으로 다시 조회해요. 앞 조회가 `observing`이면 그 뒤에 바뀐 PR 까지만 목록을 읽고, `unavailable`이면 머지 시각부터 다시 읽어요. 앞 조회가 `observing`인 기록은 목록 조회, 한도, 연결 실패에는 고쳐 쓰지 않고 다음에 이어 읽어요. 한 번 읽은 후속 PR의 수정, 되돌림 커밋 글은 `store/records/routing-corrections.json`에 PR 번호별로 남겨 다시 읽지 않아요. 이 파일은 지워도 다음 조회가 다시 채워요.

## 머신 폴더에 두는 파일

저장소가 아니라 이 머신의 orch 상태다. 루트는 `ORCH_MACHINE_DIR`, 없으면 `~/.cache/orch` 다(`skills/orch/scripts/lib/machine/machine.ts`).
터미널 handle 과 메시지 id 는 Orca 전체에서 하나라 저장소마다 나누지 않는다. 지워지면 예전 동작으로 돌아갈 뿐인 값만 둔다.

| 경로 | 담는 것 | 지우는 때 |
| --- | --- | --- |
| `github/budget.json` | 남은 GitHub 한도의 공유 기록. `[{account, host, at, resources}]` 이고 `resources` 는 `gh api rate_limit` 응답의 자원별 `{remaining, limit, reset}` 이다. `account` 는 `rate-limit.json` 과 같은 해시, `at` 은 ms 시각이다. 같은 인증 주체와 호스트가 저장소와 상관없이 1분 동안 나눠 읽고, 머지 전 검사와 머지 큐의 대기, 상주 루프의 느린 틱이 남은 비율로 간격을 늘린다. 형식과 규칙은 `skills/orch/scripts/lib/github/gh-rate-limit.ts` 가 소유한다. 임시 파일을 쓴 뒤 이름을 바꾼다 | 새 기록을 적을 때 1분이 지난 항목을 뺀다. 지워도 된다 |
| `github/budget-headers.json` | 실제 조회의 응답 헤더로 읽은 남은 한도. 형식과 쓰는 곳은 `github/budget.json` 과 같고 5분 동안 나눠 읽는다 | 새 기록을 적을 때 5분이 지난 항목을 뺀다. 지워도 된다 |
| `github/rate-limit.json` | GitHub API 한도 초과 공유 표시. `[{account, host, resource, until, at}]` 이고 `account` 는 인증 환경 변수와 gh 로그인 파일의 위치, 고친 시각의 해시 앞 16자(토큰과 로그인 이름은 적지 않는다), `until` 과 `at` 은 ms 시각이다. `until` 까지 이 머신의 모든 저장소에서 같은 인증 주체, 호스트, 자원의 gh 호출을 건너뛴다. 형식은 `skills/orch/scripts/lib/github/gh-rate-limit.ts` 가 소유한다. 임시 파일을 쓴 뒤 이름을 바꾼다 | 새 표시를 적을 때 지난 항목을 뺀다. 지워도 된다. 지우면 다음 한도 초과가 다시 적는다 |
| `session-versions/<pid>.json` | 도는 세션이 쓰는 플러그인 버전 `{marked_at, hook, orch}`. `hook` 은 훅의 버전, `orch` 는 그 환경에서 `orch` 명령이 고르는 버전(고르지 못하면 `null`)이다. 형식은 `skills/orch/scripts/lib/machine/session-version.ts` 머리 주석이 소유한다 | 그 프로세스가 끝난 뒤 다른 표시를 쓸 때 |
| `worker-holds/<해시>.json` | `orch worker send` 가 전달한 대기 조건 `{condition}`. 파일 이름은 dispatch id 의 SHA-256 이다. 같은 머신의 루프는 이 기록을 보고 worker 에게 재촉을 보내지 않는다 | 같은 dispatch 에 새 대기 조건 없이 메시지를 전달하면 지운다 |
| `worker-pauses/<해시>.json` | `orch worker pause` 가 남긴 일시 중지 표시 `{dispatch, run, repo, reason, at, ended?}`. 파일 이름은 dispatch id 의 SHA-256 이다. 뜻과 루프가 하지 않는 일은 `skills/orch/scripts/lib/worker/pause.ts` 머리 주석이 소유한다 | `orch worker unpause` 가 지운다. 그 dispatch 가 끝나거나 해제되면 `repo` 의 루프가 완료 보고를 확인하고 다음 틱에 지운다 |
| `worker-limited.json` | 마지막 `WORKER-LIMITED` 전송 성공 시각 `at`(ms)과 선택 필드 `checks`. `checks` 는 Run, 제공자 쌍의 JSON 문자열을 키로 `run`, `provider`, `at`, 마지막 확인 알림 성공 시각 `checkedAt`(선택, ms), 전송 예약 `claim`(선택, `id`와 `at`)을 둔다. | 파일 옆 잠금 안에서 다시 읽고 더 늦은 시각만 rename 으로 저장한다. 이 머신의 저장소들이 함께 읽고, 한도 확인 알림은 잠금 안에서 예약, 성공 시각만 저장하고 잠금 밖에서 보낸다. 예약은 3분 뒤 다시 시도하며 한도 기록은 발생 후 24시간에 정리한다 |
| `limit-cleared.json` | `orch worker limit-clear <제공자>` 를 부른 마지막 시각 `{<제공자>: <ms>}`. 풀리는 시각을 모르는 Codex 크레딧 소진 가운데 이 시각까지의 기록은 새 띄우기가 풀린 것으로 본다. 형식은 `skills/orch/scripts/lib/worker/limit-cleared.ts` 머리 주석이 소유한다 | 지우지 않는다. 파일 옆 잠금 안에서 읽고 rename 으로 쓴다. 지워지면 그 소진을 다시 소진으로 본다 |
| `questions-closed/<해시>.json` | 루프가 확인한 종료 근거 `{run, id, reason}`. 파일 이름은 Run 과 질문 id 의 SHA-256 이다. 질문별 파일을 옆 파일에 쓴 뒤 rename 해 여러 저장소의 동시 쓰기가 서로 덮지 않게 한다. 질문 조회가 저장소와 무관하게 미답변에서 뺀다. 저장소의 옛 `state/questions-closed.json` 은 루프가 읽을 때 이 기록으로 옮긴다 | 루프가 마지막 조회나 저장 뒤 30일이 지난 파일을 지운다. 질문 조회는 여전히 관측되는 닫힌 질문의 시각을 갱신한다. 갱신과 정리 실패는 질문 판정이나 틱을 막지 않는다 |
| `questions-dismissed.json` | 닫은 질문 `{<질문 id>: <이유>}`. 이유는 `dispatch_inactive` 나 `answer_conflict` 다. `send-to-worker` 가 reply 를 그 코드로 거절받으면 쓰고, 질문 조회(`lib/coordinator/questions.ts` 의 `snapshot`)가 미답변에서 뺀다 | 지우지 않는다 |
| `worker-lists/<해시>.json` | Run 하나의 worker 목록을 끝까지 읽은 기억 `{rows, readAt}`. 파일 이름은 Orca 실행 파일과 Run id 의 SHA-256 이다. 상주 루프의 틱과 살아 있는 worker 만 보는 명령이 끝난 기록을 다시 읽지 않는 데 쓴다. 쓰는 조건과 끝까지 다시 읽는 조건은 `skills/orch/scripts/lib/worker/worker-pages.ts` 머리 주석이 소유한다 | 옆 파일에 쓴 뒤 rename 한다. 쓸 때 7일 동안 고치지 않은 파일을 지운다. 지우면 다음 조회가 끝까지 읽는다 |
| `worker-terminals/<해시>.json` | 이 맥의 모든 worker 터미널 handle 목록. 보드 창들이 자기가 worker 인지 다시 볼 때 함께 쓴다. 형식과 기한은 `skills/orch/scripts/lib/board-queries/board-worker-terminal.ts` 머리 주석이 소유한다 | 지우지 않는다. 다시 만들 때 rename 으로 바꾼다 |
| `send-hook-cache.json` | worker 터미널 send hook 이 worker 가 아니라고 정한 에이전트 터미널 `{<handle>: <epoch ms>}` | 쓸 때마다 기한(`ORCH_SEND_HOOK_CACHE_SEC`, 기본 600초)이 지난 항목을 지운다 |
| `model-watch.json` | 루프의 하루 한 번 모델 감지 기록. `checked_at`(목록을 마지막으로 읽은 시각, ms 또는 null), `baseline`(첫 목록의 기준점 모델 목록 또는 null), `models`(마지막으로 읽은 목록), `found`(기준점 뒤에 나타난 현재 세대 모델), `decided`(보드에서 닫은 새 모델 결정. 모델에서 `{at, via}` 로. via 는 닫힌 항목을 본 보드 경로다. 든 모델은 어느 저장소에도 다시 알리지 않는다), `repos`(저장소 경로에서 `{checked_at, announced, boarded, tables}` 로. `boarded` 는 보드 쓰기에 성공한 모델이다. `tables` 는 `"table-pr"` 를 마지막으로 올린 표 PR `{pr, at, keys}` 로, `"<옛>><새>"` 나 `"skip:<옛>><새>@<effort>"` 를 `{pr, at}` 로). 옆 잠금 파일 안에서 읽고 rename 으로 쓴다. 형식과 판정은 `skills/orch/scripts/loop/model-watch.ts` 머리 주석이 소유한다 | 지우지 않는다. 지우면 다음 감지가 그때 목록을 기준점으로 새로 잡는다 |
| `routing-policy.json` | 루프의 하루 한 번 배정 스냅샷. `recalculated_at`(성공한 재계산 시각, ms), `account_id`(목록을 읽은 Codex 계정 id, 시스템 기본은 null), `catalog`(후보 `{agent, model, effort}`), `rows`(행마다 `id`, `calculated_at`, `held_reason`, `size_weights`, `period`, `candidates`, `distribution`, `default_candidate`, `previous_default`, `changed_at`, `change_reason`, `history`, `policy_version`, `excluded_mixed`). `excluded_mixed` 는 모델이 섞여 비교에서 뺀 PR 수이고 옛 스냅샷에는 없다. `candidates` 는 `agent`, `model`, `effort`, `ratio`, `rank`, `verdict`, `issues`, `weighted_cost`, `by_size` 다. `distribution` 은 `ready` 또는 `withheld` 다. 옆 잠금 파일 안에서 다시 읽고, 임시 파일에 쓴 뒤 rename 한다. 형식은 `skills/orch/scripts/lib/usage/routing-policy.ts` 머리 주석이 소유한다 | 지우지 않는다. 지우면 다음 성공한 재계산이 새 파일을 만든다 |
| `wait-events.json` | 사건 대기의 실패 알림 기록. `boards` 의 보드 실경로 아래 `"<항목 id>#<줄 글>"` 에서 실패 종류(`unknown-event`, `no-owner`, `exit`, `timeout`, `overflow`, `spawn`, `orphan`)로 간다. 같은 줄의 같은 종류는 한 번만 알린다. 형식은 `skills/orch/scripts/lib/advance/wait-events.ts` 머리 주석이 소유한다 | 틱 자식이 옆 잠금 파일 안에서 읽고 옆 파일에 쓴 뒤 rename 한다. 줄이 끝났거나 글이 바뀌었거나 "아직" 이 나오면 지운다. 보드 파일이 없어진 기록은 쓸 때 지운다 |
| `step-ready.json` | 다음 단계 알림 기록. 보드 파일마다 하나다. `boards` 의 보드 실경로 아래 `notices` 를 두고, 그 항목 id 아래 `step`(사건 꼬리표를 뗀 글), `mark`(auto/ask), `at`(ms), `again`(재알림에 쓴 한도 알림 시각 또는 null)을 둔다. 같은 보드를 보는 여러 저장소의 루프가 이 기록 하나를 나눠 써서 같은 단계를 한 번만 알린다. 보드의 기록이 없으면 그 저장소의 옛 `state/step-ready.json` 을 이어받는다. 형식은 `skills/orch/scripts/lib/advance/step-ready.ts` 머리 주석이 소유한다 | 틱 자식이 옆 잠금 파일 안에서 읽고 옆 파일에 쓴 뒤 rename 한다. 같은 단계는 worker 가 떠도 유지하며 글 변경, 항목 완료 때 지운다. 보드 파일이 없어진 기록은 쓸 때 지운다 |
| `board-auto-notified.json` | 자동 반영 알림을 보낸 기록. 열쇠는 `<보드 실경로>#<항목 id>` 이고 값은 `<종류>:<PR>@<at>` 이다. 적은 값과 다르면 새 반영이다. 보낸 뒤에 적는다. 형식은 `skills/orch/scripts/lib/board/board-auto-notice.ts` 머리 주석이 소유한다 | 보드에 없는 항목의 값은 쓸 때 지운다 |
| `repo-visibility.json` | 저장소마다 기억한 GitHub 공개 여부 `{<공통 git 폴더의 실제 경로>: {visibility, at}}`. visibility 는 `public`, `private`, `unknown`(읽지 못함), at 은 ms 다. 비공개 낱말 검사(worker 훅, 머지 전 검사, doctor)가 쓴다. 옆 파일에 쓴 뒤 rename 한다. 형식과 기한은 `skills/orch/scripts/lib/private-words.ts` 머리 주석이 소유한다 | 지우지 않는다. 읽은 값은 1시간, `unknown` 은 10분이 지나면 다음 조회가 덮는다 |
| `heavy-slot/` | 맥 공용 무거운 검사 대기열. 등록 `<pid>.json`(`weight`, `lane`, `idle` 칸 포함), 잠금 `queue.lock`, 허용량 `allowance.state`(`{capacity, raisedAt, last}`). 모든 저장소가 함께 쓴다. 형식과 규칙은 `skills/orch/scripts/slot/heavy-slot.ts` 머리 주석이 소유한다 | 끝난 pid 의 등록은 다음 검사가 회수한다. 허용량은 기다리는 검사가 없을 때 반납하면 줄어든다 |
| `remote-slot/<호스트>/` | 원격 호스트별 검사 대기열. 폴더 이름은 별칭이 `ssh -G` 에서 가리키는 실제 호스트(소문자)다. 등록 `<pid>.json`(`slots` 칸이 그 저장소의 `remote.slots`), 잠금 `queue.lock`, 메모리 부족으로 거절된 검사를 다시 보낼 수 있는 시각 `retry.state`(`{at}`, epoch ms). 같은 호스트를 쓰는 저장소가 다른 별칭을 써도 함께 쓴다. 맥 상태를 보지 않는다 | 끝난 pid 의 등록은 다음 검사가 회수한다 |
| `cloud/` | 클라우드 세션 시작에 쓰는 파일. 셀 작업이 있는 orch 루트마다 한 파일인 `active/`, 시작 잠금 `launch.lock`, 시작용 저장소 복사본 `repos/`, 시작 스크립트에 넘기는 작업 파일 `jobs/`, 클라우드용 계정의 한도를 마지막으로 읽은 값 `limits.json`(계정 id `accountId`, 읽은 시각의 밀리초 값 `readAt`, 창마다 사용률과 초기화 시각을 담은 `windows`. 메일과 토큰은 적지 않는다). 규칙은 `skills/orch/scripts/lib/cloud/gate.ts`, `start.ts`, `limit-memory.ts` 가 소유한다 | `active/` 의 파일은 셀 작업이 없으면 루프가 지우고, `jobs/` 의 파일은 시작 스크립트가 읽고 지운다. `limits.json` 은 Orca 가 더 새로운 값을 줄 때마다 바뀌고, 지우면 Orca 가 그 계정의 값을 다시 줄 때까지 기억한 값 없이 판단한다. 폴더를 지우면 루프가 다시 적을 때까지 맥 전체의 수가 적게 세어지고, `orch worker cloud-setup` 을 다시 해야 한다 |
| `capacity/` | 맥 상태 판단의 기록. 잠금 `lock`, 최근 3분 표본 `samples.json`, 열림과 닫힘 상태 `state.json`, 판단마다 한 줄인 `log.jsonl`(CPU 여유, 메모리 free, 1분 load, 상태), 기록 정리 시각 `log-pruned`. 형식은 `skills/orch/scripts/lib/machine/machine-capacity.ts` 머리 주석이 소유한다 | 표본은 3분, `log.jsonl` 은 하루가 지나면 지운다. 깨진 파일은 지우고 닫힘에서 다시 시작한다 |
| `worker-launch/` | 모든 저장소가 공유하는 worker 띄우기 잠금, 마지막 증원 `allowance.json`, Orca 목록에 반영되기 전 자리 예약 `start-*.json` | 다음 요청이 확인한 시작이나 시한이 지난 기록을 회수한다 |
| `distribute/` | 넘김 장부 `ledger.json` 과 잠금 `lock`. 장부는 이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능 목록 `{id, rows: [{instance, repo, item, issue?, handoff?, recordedAt, endedAt?, endReason?}], checkedAt?}` 다. 열쇠는 `repo`(주 checkout 실경로)와 `item` 이고, 인스턴스별 상한을 모든 저장소가 함께 센다. `endReason` 은 `issue-closed`, `returned`, `record-gone` 이다. 형식과 규칙은 `skills/orch/scripts/lib/distribution/handoff-ledger.ts` 머리 주석이 소유한다 | 끝난 줄은 최근 50개만 남긴다. 장부를 잃으면 각 저장소의 상주 루프가 보낸 인계 기록으로 줄을 다시 만든다 |
| `codex-latest.json` | `orch doctor` 가 읽은 Codex CLI 최신 버전 `{version, at}`(ms). `skills/orch/scripts/doctor/codex-version.ts` 가 쓴다 | 12시간이 지나면 다음 doctor 가 다시 읽어 덮는다 |
| `session-reclaim.lock` | 대화 기록 회수 잠금. 잠금을 잡은 루프만 지운다. 값은 없고 잠금 파일만 있다 | 잠금을 놓으면 지운다. 못 잡으면 그 틱은 건너뛴다 |
| `orphan-repos.json` | 루프가 꺼진 다른 저장소를 차례로 본 기록 `{"repos": {<주 checkout 실경로>: {checked_at, skipped?}}}`. `checked_at` 은 판정을 시작한 ISO 시각, `skipped` 는 그때 건너뛴 이유다. 판정과 알린 시각은 그 저장소의 `orphans.json` 에 있다. 형식은 `skills/orch/scripts/lib/cleanup/orphan-repos.ts` 가 소유한다 | Orca 의 저장소 목록에서 빠진 저장소의 항목을 다음 차례에 지운다. 지워도 된다. 지우면 한 번 일찍 다시 본다 |
| `orphan-repos.lock` | 다른 저장소를 보는 루프를 머신에 하나로 두는 잠금. 쥔 루프의 pid 한 줄이다 | 한 차례가 끝나면 지운다. 쥔 루프가 죽었으면 다음에 온 루프가 회수한다 |
| `disk-notice.json` | 디스크 알림을 보낸 시각 `sent_at`(ms). 여유 기준 아래로 떨어진 알림의 24시간 간격에 쓴다 | 지우지 않는다. 지워지면 다음 기준 미달에서 한 번 더 보낸다. 기준 위로 올라도 시각은 남긴다 |

루프 알림은 Orca 의 Run 메일함이 소유한다. `source: orch-loop`, `kind`, `pr` payload 로 구분한다. 종류는 알림을 내는 `skills/orch/scripts/loop/steps/` 의 단계 파일과 `loop/lifecycle.ts`, `loop/model-watch.ts` 가, 전송 실패 처리는 `lib/coordinator/notice-transport.ts` 가 소유한다.
루프가 이미 처리한 완료 보고와 알린 질문의 기록은 [`notices/` 목차](#notices-알림을-이미-보냈는지)의 schema 파일이 정의한다. PR 없는 작업은 띄우기 기록의 `completion: "none"` 으로 구분한다.

loop.json 의 restart_notices 는 보내지 못한 재시작 알림을 Run 에서 이전 alive_at 으로 연결한다. 성공한 알림은 목록에서 뺀다. 앞 루프에서 등록을 뺀 Run 은 전송 실패도 한 번 시도한 뒤 목록에서 뺀다. 지금 등록된 Run 의 실패는 다음 틱이 재시도한다.

`loop.json` 의 `ci` 는 PR 번호마다 검사 상태를 기록한다. 옛 상태에 `holdOnly: true` 가 남아 있으면 같은 HEAD 의 실패를 한 번 다시 알리고 표지를 없앤다.

## 사용자 설정 파일

저장소에도 머신 폴더에도 두지 않고 사용자가 직접 관리하는 파일이다. 어느 저장소에도 커밋하지 않는다.

| 경로 | 담는 것 | 읽는 곳 |
| --- | --- | --- |
| `~/.config/orch/config.json` | 이 맥 하나의 orch 설정(머신 설정). `ORCH_MACHINE_CONFIG` 로 바꾼다. 키는 아래 표이고 `orch config <동작> --machine` 이 읽고 쓴다. 키와 검사는 `skills/orch/scripts/core/machine-config.ts` 가 소유한다 | 맥 공용 검사 대기열(`slot/heavy-slot.ts`), worker 띄우기, 상주 루프의 분배 단계(`lib/distribution/distribute.ts`), 클라우드 세션 시작과 알림(`lib/cloud/gate.ts`, `loop/steps/cloud-notices.ts`). 읽는 쪽은 자기 절만 검사해, `distribute` 절이 틀려도 `capacity` 는 그대로 읽는다. 상주 루프의 대화 기록 회수와 디스크 알림은 `machine.session_keep_days` 와 `machine.disk_free_gb` 만 읽고, 저장소 설정은 읽지 않는다 |
| `~/.config/orch/peer-boundary.json` | 두 맥 협업의 머신 정책. 옛 이름 `multi-mac.json` 은 새 이름이 없을 때만 읽는다. 홈은 `os.userInfo()` 로 정해 `HOME` 이나 작업 디렉터리로 바꾸지 못한다. 키는 아래 "두 맥 머신 정책의 키" 표다 | 두 맥 경계 훅(`skills/orch/hooks/block-cross-mac.ts`), orca 래퍼(`skills/orch/scripts/lib/multi-mac/orca`)와 점검 명령. 테스트는 `ORCH_MULTI_MAC_POLICY` 로 경로를 바꾸고, 훅은 명령 안의 이 대입을 막으며 점검 명령은 이 변수가 있으면 FAIL 을 낸다. 없거나 틀리면 교차 맥 호출을 모두 막는다. 등록하는 순서는 `orch distribute --help`, 판정은 `skills/orch/scripts/lib/distribution/multi-mac-policy.ts` 머리 주석이 소유한다 |
| `~/.config/orch/private-words.txt` | 공개 저장소에 들어가면 안 되는 낱말 목록. 한 줄에 낱말 하나이고 앞뒤 빈칸은 뺀다. 빈 줄과 `#` 로 시작하는 줄은 건너뛴다. 대소문자를 가리지 않는 부분 문자열로 찾는다 | 공개 저장소의 worker 커밋 훅, `orch queue gate` 와 머지 큐, 루프의 보류 이유 가리기, `orch doctor`(없으면 `PRIVATE-WORDS-MISSING`). 머신 정책의 `peers[].devices` 도 같은 검사에 더한다. 목록이 없거나 비었고 장치 이름도 없으면 검사하지 않는다. 동작은 [비공개 낱말 검사 설계](features/merge/private-leak-guard/design.md)가 소유한다 |

`~/.config/orch/` 에는 사용자가 쓰는 설정 말고 orch 가 쓰는 기록도 하나 둔다. 지워도 되는 값만 두는 머신 폴더(`~/.cache/orch`)와 달리, 잃으면 회수 근거가 사라지는 값이다.

| 경로 | 담는 것 | 지우는 때 |
| --- | --- | --- |
| `docker-created/<dispatch>.json` | docker 래퍼가 그 dispatch 의 워크트리에서 만든 Docker 자원의 생성 인덱스. 머신 설정 파일(`ORCH_MACHINE_CONFIG`, 기본 `~/.config/orch/config.json`)과 같은 폴더 아래다. 필드는 `dispatch`(dispatch id), `repo`(주 checkout 실경로), `worktree`(워크트리 실경로), `daemon`(자원을 만든 Docker 데몬의 ID), `resources.containers`(컨테이너 전체 ID), `resources.images`(이미지 ID), `resources.volumes`(볼륨 이름)다. 같은 값은 한 번만 둔다. 파일 옆 잠금 안에서 다시 읽고, 임시 파일에 쓴 뒤 rename 한다. 래퍼는 docker 가 성공한 뒤에만 더한다. 정리는 지금 데몬의 ID 가 `daemon` 과 같은 인덱스만 회수하고, 다르면 파일을 그대로 둔다. 정리는 이미지를 지울 때 이 ID 와 라벨이 둘 다 있어야 지운다. 형식과 쓰기는 `skills/orch/scripts/lib/cleanup/docker-index.ts`, 회수 판정은 `skills/orch/scripts/lib/cleanup/docker.ts` 머리 주석이 소유한다 | 정리가 지웠거나 이미 없는 자원을 뺀다. 남길 자원이 없고 워크트리도 없으면 파일을 지운다. 삭제가 실패하거나 남은 컨테이너가 쓰는 자원은 남겨 다음 정리가 다시 본다 |

머신 설정의 키:

| 키 | 값 | 기본 | 뜻 |
| --- | --- | --- | --- |
| `capacity.slot_max` | 양의 안전한 정수 | 4 | 맥 공용 검사 대기열의 안전 상한. 맥 상태와 관계없이 동시에 도는 검사의 무게 합이 이 값을 넘지 않는다 |
| `capacity.worker_max` | 양의 안전한 정수 | 10(`machine.unattended` 가 참이면 3) | 맥 전체 worker 의 안전 상한. worker 띄우기(`orch worker launch`, 루프의 띄우기 대기열)가 읽는다 |
| `capacity.open_cpu` | 0 이상 100 이하의 수 | 30 | 닫힌 맥이 열리는 CPU 여유 비율(%). 환경 변수 `ORCH_CAPACITY_OPEN_CPU`, 이 키, 기본값 순서로 읽는다. 최근 1분 동안 노는 CPU 가 이 값 이상이어야 검사 대기열이 열린다. worker 띄우기는 이 값을 보지 않는다 |
| `capacity.close_cpu` | 0 이상 100 이하의 수 | 15 | 열린 맥이 닫히는 CPU 여유 비율(%). 환경 변수 `ORCH_CAPACITY_CLOSE_CPU`, 이 키, 기본값 순서로 읽는다. 열림 기준(`capacity.open_cpu`)보다 작아야 한다. 같거나 크면 `orch config set` 이 거절하고, 파일을 직접 고쳐 그렇게 되면 읽는 쪽이 한 번 알리고 두 기준 모두 기본값을 쓴다. `orch doctor` 는 `INVALID-CONFIG <파일 경로> <이유>` 로 알린다. 한쪽만 적으면 다른 쪽은 기본값으로 비교한다 |
| `capacity.min_mem` | 5 이상 100 이하의 수 | 35 | 검사와 worker 를 시작할 메모리 free 의 최소 비율(%). 환경 변수 `ORCH_CAPACITY_MEM`, 이 키, 기본값 순서로 읽는다. 검사 대기열의 열림과 닫힘, worker 띄우기, 메모리 대기(`orch slot mem`)가 함께 쓴다. 메모리 대기의 `EASY_FREE_PCT` 기본값은 이 값보다 2 높다. 범위를 벗어나면 `orch config set` 이 거절하고, 파일을 직접 고쳐 그렇게 되면 읽는 쪽이 한 번 알리고 기본값을 쓴다 |
| `capacity.launch_cpu` | 0 이상 100 이하의 수 | 없음(CPU 를 보지 않음) | worker 띄우기가 기다리는 최소 CPU 여유 비율(%). 값이 있으면 CPU 여유가 그보다 작을 때 띄우기가 대기 목록에서 기다린다. 없으면 메모리 free, 상한, 증원 간격, 차례만 본다. 검사 대기열은 이 값을 읽지 않는다 |
| `capacity.grow_interval_sec` | 양의 안전한 정수 | 120 | 맥 전체 worker 수를 늘리는 띄우기 하나 뒤 다음 증원까지 기다리는 초. worker 띄우기가 읽는다. 검사 대기열의 증원 간격은 이 키와 관계없이 2분이다 |
| `machine.unattended` | bool | false | 이 머신이 사람이 없는 원격 인스턴스인지. 참이면 `capacity.worker_max` 의 기본값이 3 이고, 코디네이터는 `orch relay --help` 대로 사용자 결정 질문과 확인 요청을 `orch relay ask` 로 그 기능을 넘긴 맥에 전한다. 비공개 낱말 목록이 없으면 질문 전달, 되돌림의 push 와 인계 요약, 이슈 만들기를 하지 않는다. `orch config set machine.unattended true --machine` 으로 적는다 |
| `machine.session_keep_days` | 양의 안전한 정수, 또는 JSON `false` | 14 | 상주 루프가 orch 워크트리 대화 기록을 지우기 전에 두는 보관 일수. `false` 면 지우지 않는다. `0` 은 거절한다 |
| `machine.disk_free_gb` | 0 이상의 유한한 수 | 50 | 홈 폴더 여유 알림 기준(GB, 1024^3). `0` 이면 여유가 음수가 될 수 없어 알림이 나가지 않는다. 음수는 거절한다 |
| `cloud.account` | Orca 의 Claude 계정 id | 없음(클라우드에서 시작하지 않음) | 클라우드 세션을 시작할 계정. 바꾸면 `orch worker cloud-setup` 을 다시 한다 |
| `cloud.max` | 양의 안전한 정수 | 2 | 맥 전체에서 동시에 도는 클라우드 작업 수의 상한 |
| `cloud.weekly_limit` | 0 이상 100 이하의 수 | 80 | 그 계정의 주간 사용량(%)이 이 값을 넘으면 시작하지 않는다 |
| `cloud.deadline_min` | 양의 안전한 정수 | 60 | 시작한 뒤 이 분 안에 PR 이 없으면 `CLOUD-OVERDUE` 로 알린다 |
| `distribute.instances` | `[{"id", "max", "unattended"}]` | 없음(넘기지 않고 받기만 함) | 기다리는 기능을 넘길 인스턴스. 적은 순서가 우선순위다. `id` 는 머신 정책의 `peers[].id`, `max` 는 그 인스턴스로 넘겨 두고 끝나지 않은 기능 수의 상한(양의 안전한 정수, 기본 2)이다. `unattended` 는 쓰지 않는 키다. 적혀 있어도 bool 이면 받고 무시한다. 사람이 없는 인스턴스에도 기능 단계와 관계없이 넘기고, 그 인스턴스의 질문은 맥으로 전해진다. `orch config set distribute.instances '<JSON>' --json --machine` 으로 적는다 |
| `distribute.wait_min` | 양의 안전한 정수 | 10 | 대기 목록에 등록한 때부터 넘기기까지 기다리는 분 |

두 맥 머신 정책의 키:

| 키 | 값 | 뜻 |
| --- | --- | --- |
| `version` | 1 | 형식 버전 |
| `role` | `personal` 이나 `company` | 이 맥의 역할 |
| `owner` | GitHub 소유자 이름 | 이 소유자의 저장소는 비공개여도 협업한다. 다른 소유자의 저장소는 공개일 때만 허용한다 |
| `self` | `{"id", "name"}`, 선택 | 이 맥. `id` 는 상대 맥이 `peers[].id` 로 적는 안정 환경 id, `name` 은 맡음 댓글과 보드에 보일 이름이다. 맡음과 인계에만 쓰고, 없으면 그 명령이 설정 안내를 낸다. 경계 판정은 이 칸을 읽지 않는다 |
| `peers` | `[{"id", "names", "addresses", "devices"}]` | 보호할 상대 맥. `id` 는 안정 환경 id, `names` 는 지금과 예전 Orca 환경 이름, `addresses` 는 원격 셸에서 막을 주소와 호스트 별칭이다. `devices`(선택)는 Orca 가 그 상대에서 온 메시지의 보낸 쪽 뒤에 붙이는 장치 이름 목록이고, `match: "environment"` 규칙의 상대에는 꼭 둔다. 공개 저장소의 비공개 낱말 검사도 이 장치 이름을 낱말로 본다 |
| `repos` | `[{"repo", "peer", "coordinators"}]` 또는 `[{"repo", "peer", "match": "environment"}]` | 허용 저장소. `repo` 는 GitHub `owner/name`, `peer` 는 `peers` 의 `id`, `coordinators` 는 그 저장소에서 보낼 수 있는 상대 코디네이터 주소다. 한 저장소에 상대가 여럿이면 상대마다 한 줄씩 적고, 판정은 `--on` 이 가리키는 상대의 줄로 한다. `coordinators` 대신 `match: "environment"` 를 두면 그 상대를 터미널 주소가 아니라 환경과 장치 이름으로 알아본다. 보낼 때는 `--to` 가 저장소 설정에 지금 적힌 주소인지만 보고, 받을 때는 보낸 쪽 장치가 `devices` 에 있는지 본다. 사람 없이 다시 뜨는 상대(홈서버)에 쓴다. 둘을 함께 두지 않는다 |
