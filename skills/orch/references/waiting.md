# Orca 메시지로 기다리기

worker 를 띄운 뒤 코디네이터가 무엇을 기다리고, 깨어나면 무엇을 할지 찾는 문서다.
알림을 받았으면 [루프 알림](#루프-알림) 표에서 제목의 첫 낱말을 찾는다.
압축, 플러그인 갱신, 세션 마무리처럼 때가 정해진 일은 그 아래 절에 있다.

| 낱말 | 뜻 |
| --- | --- |
| Orca, `orca` | 터미널과 메시지를 관리하는 앱과 그 명령이다. `orch` 는 그 위에서 도는 이 스킬의 명령이다 |
| 코디네이터, worker | 일을 나눠 맡기고 머지까지 책임지는 세션과, 지시서를 받아 일하는 세션이다 |
| 지시서, 후속 지시서 | worker 에게 넘기는 작업 파일과, 이미 띄운 worker 에게 더 보내는 작업 파일이다 |
| Run | 코디네이터 하나와 그 worker 들을 묶는 단위다. 저장소에 쓰는 일은 메인 Run 하나가 맡는다 |
| dispatch | worker 를 한 번 띄운 기록이다. 명령의 `<id>` 에는 알림 본문에 있는 이 번호를 넣는다 |
| 상주 루프 | 저장소마다 하나 떠서 질문, CI, 머지, 정리를 지켜보는 프로세스다 |
| 머지 큐 | PR 을 차례로 검사하고 머지하는 orch 명령이다. GitHub 의 merge queue 가 아니다 |
| 보드 | 진행 항목과 단계, 승인 대기를 보여 주는 목록이다. `[auto]` 는 바로 띄울 단계, `[ask]` 는 사용자에게 물을 단계다 |
| 인스턴스 | orch 를 돌리는 컴퓨터 하나다. 제공자는 Claude, Codex 같은 모델 회사다 |

## 기다리기 시작

1. 저장소마다 `orch loop start` 를 한 번 부른다. 상주 루프가 뜬다.
2. 턴을 끝낸다. worker 의 질문과 보고, 루프의 알림이 오면 Orca 가 코디네이터를 깨운다. 따로 기다리는 명령은 없다.

루프는 저장소의 메인 코디네이터 한 명이 맡는다. `orch loop start` 가 막히면 [`requests.md`](requests.md#orch-loop-start-가-막을-때) 를 따른다.

## 메시지가 오면

- **사용자와 대화 중이면 사용자 답을 먼저 하고, 깨운 메시지는 답에 덧붙이거나 다음 턴에 처리한다. 결정 질문이면 사용자에게 같이 묻는다.**
- Orca 가 메시지를 읽을 `check` 명령을 알려 주면 그 명령으로 읽는다.

| 받은 것 | 할 일 |
| --- | --- |
| worker 의 질문 | [`replying.md`](replying.md) 대로 답하거나 사용자에게 묻는다 |
| `준비됨 #<PR>, head <SHA>` | [완료 검증](verification.md)을 한다 |
| `worker_done` | 이것만으로 완료로 보지 않는다. [머지 전에 온 완료 보고](#머지-전에-온-완료-보고)가 아니면 [완료 검증](verification.md)을 한다 |
| `APPROVED <id>`, `REVISE <id>`, `DECLINED <id>` | 사용자가 보드 창에서 누른 답이다. [보드 승인](replying.md#보드-승인)을 따른다 |
| 그 밖의 제목 | [루프 알림](#루프-알림) 표에서 찾는다 |

`worker_done`, 머지, 배포를 확인했으면 그 보드 항목의 다음 단계도 본다.
다음 단계가 `[auto]` 나 `[ask]` 면 [다음 단계 이어 가기](replying.md#다음-단계-이어-가기)를 따른다.

## 루프 알림

제목의 첫 낱말이 알림 이름이다. 제목이 한국어인 몇 가지는 표에 그 제목을 적었다. 할 일이 "없음" 이면 읽고 넘어간다.
표에 없는 이름은 orch 스킬 폴더의 `scripts/` 전체에서 그 낱말을 찾는다.

- "(모음)" 이 붙은 알림은 급하지 않아 `DIGEST` 한 통으로 모아서 온다. 나머지는 바로 온다.
- HEAD 는 PR 의 마지막 커밋이다.

| 알림 | 뜻 | 할 일 |
| --- | --- | --- |
| **worker** | | |
| `UNANSWERED` | 기술 질문에 10분 넘게 답하지 않았다 | 본문의 질문마다 답한다. [답하지 않은 질문](#답하지-않은-질문)을 본다 |
| `DECISION-PENDING` | 사용자가 정할 질문이 왔다 | [결정 질문](user-report.md#결정-질문) 형식으로 묻고, 답을 원래 질문에 보낸다. 이미 물은 것은 다시 묻지 않는다 |
| `WORKER-LOST` | 일이 남은 worker 의 터미널이나 연결이 사라졌다 | [사라진 worker](#사라진-worker)를 따른다 |
| `WORKER-LIMITED` | worker 가 사용 한도에 걸렸다 | 사용자에게 묻지 않고 다음 제공자로 넘긴다. [사용 한도에 걸린 worker](#사용-한도에-걸린-worker)를 본다 |
| `WORKER-STALLED` | worker 화면이 오류나 빈 입력란에서 멈췄다 | `orch worker screen <터미널>` 로 화면을 보고 `orch worker send` 로 이어 가게 한다 |
| `WORKER-IDLE` | 움직임이 없거나(`idle`) 프로세스가 끝났다(`exited`) | `idle` 이면 `orch worker continue --dispatch <id>`, `exited` 면 `WORKER-LOST` 와 같다 |
| `DONE-RETURNED` | 머지 전에 온 완료 보고를 루프가 worker 에게 되돌렸다 | 없음. 그 worker 를 완료로 보지 않는다 |
| `DONE-SUSPECT` | 완료 보고에 근거가 없고, 루프가 되돌리지 못했다 | [머지 전에 온 완료 보고](#머지-전에-온-완료-보고)를 따른다 |
| `DONE-HANDOFF` | 다른 인스턴스로 넘기는 중이라 완료 보고를 되돌리지 않았다 | 없음. 넘기기를 그만두려면 본문의 두 명령을 차례로 부른다 |
| `OLD-RUN-WORKER` | 메인을 넘겨받은 뒤에도 옛 Run 에 worker 가 남았다 | 마지막 보고를 읽는다. worker 의 턴이 끝났으면 `orch loop start --take-over` 로 옮긴다 |
| **PR 과 CI** | | |
| `CI-FAILED` | PR 의 검사가 실패했다. 본문 끝이 처리 결과다 | [CI 실패 알림](#ci-실패-알림)에서 처리 결과를 찾는다 |
| `CONFLICT-STALLED` | 충돌을 풀 worker 를 띄웠지만 시작하다 멈췄다 | 화면을 확인하고 다시 띄울지 사용자에게 묻는다 |
| `CONFLICT-ORPHAN` | 충돌이 났는데 맡길 worker 를 찾지 못했다 | worker 를 골라 [후속 지시서](replying.md#충돌과-리뷰-반영은-만든-worker-가-이어-받는다)를 직접 보낸다 |
| `QUEUE-CONFLICT` | 머지 큐가 충돌 때문에 PR 을 뺐다 | PR 을 만든 worker 가 충돌을 풀게 한다 |
| `QUEUE-DROPPED` | 머지 큐가 PR 을 뺐다 | 본문의 이유를 해결하고 다시 큐에 넣는다. worker 에게 보내지 못했다고 적혀 있으면 그 이유를 대신 전한다 |
| `QUEUE-STUCK` | 머지 큐가 멈춘 채 자리를 쥐고 있다 | 본문의 프로세스를 확인하고 `orch queue stop` 을 부른다 |
| `FINISH-MISSING` | 머지됐는데 마무리가 돌지 않았다 | 본문의 `orch queue finish <PR>` 을 부른다 |
| `AUTO-MERGE` | 준비된 PR 을 루프가 머지 큐에 넣었다 | 없음 |
| `AUTO-MERGE-END` | 루프가 시작한 머지 큐가 끝났다 | 실패면 본문의 로그에서 이유를 찾아 해결한다. 성공이면 다음 단계를 본다 |
| `AUTO-MERGE-NO-REVIEW` | 지금 HEAD 의 리뷰 결과가 없어 머지하지 않았다 | 없음. 리뷰가 생기면 루프가 다시 한다. 계속 없으면 리뷰 설정을 본다 |
| `MIGRATION-CLASH` | 마이그레이션 번호가 겹쳐 머지하지 않았다 | 그 PR 의 worker 에게 `orch queue reserve --again` 으로 번호를 다시 받게 한다 |
| `MIGRATION-BLOCKED` | 더 낮은 번호를 쓰는 PR 이나 예약을 오래 기다린다 | 막는 쪽 worker 가 번호를 다시 받게 한다. 버린 브랜치면 본문의 정리 명령을 쓴다 |
| `REVIEW-QUOTA` | 리뷰 봇이 사용 한도에 걸렸다 | 없음. 풀리면 루프가 다시 요청한다. 급하면 직접 리뷰한다 |
| `BOT-PR-QUEUED` | 봇이 연 PR 을 머지 큐에 넣었다 | 없음 |
| `BOT-PR-HELD` | 봇이 연 PR 이 머지 전 검사에 막혔다 | 본문의 이유와 로그를 보고 해결한다 |
| `EXTERNAL-PR-PUSHED` | 지켜보는 외부 PR 에 새 커밋이 왔다 | PR 을 읽고 리뷰할지 정한다. 머지와 정리는 하지 않는다 |
| `EXTERNAL-PR-REPLY` | 지켜보는 외부 PR 의 작성자가 답글을 달았다 | 답글을 읽고 답을 정한다. 머지와 정리는 하지 않는다 |
| **보드와 다음 단계** | | |
| `STEP-READY auto`, `STEP-READY ask` | 다음 단계를 띄우거나 사용자에게 물을 때가 됐다 | [다음 단계 이어 가기](replying.md#다음-단계-이어-가기)를 따른다 |
| `IDLE-ITEM` | 진행 중 항목에 worker 가 없는 채 30분이 지났다 | [worker 없이 멈춘 항목](#worker-없이-멈춘-항목)을 따른다 |
| `STAGE-STALLED` (모음) | worker 없이 같은 단계가 오래 멈췄다 | `IDLE-ITEM` 과 같다 |
| `WAIT-EVENT` | 기다리던 사건이 끝났다 | 그 항목의 다음 단계를 본다 |
| `WAIT-EVENT-ERROR` | 사건을 확인하는 명령이 실패했다 | 본문의 이유대로 설정 `board.wait_events` 나 그 명령을 고친다 |
| `STEP-CHECK-REFUSED` | 배포 뒤 확인 명령을 돌릴 수 없다 | 이유를 고치고 [배포 뒤 확인](board.md#배포-뒤-확인)대로 다시 붙인다 |
| `STEP-CHECK-FAIL` | 확인할 PR 이 머지 없이 닫혔거나, 확인이 30분 동안 실패했다 | 닫혔으면 다른 PR 로 다시 붙인다. 실패면 본문의 출력을 보고 원인을 고친다 |
| `FOLLOWUP-READY` | 배포가 끝나 배포 뒤 할 일을 할 수 있다 | 본문의 일을 하고 `orch followup done <PR>` 을 부른다 |
| `BOARD-UNMATCHED` | 머지된 PR 을 어느 단계에 반영할지 찾지 못했다 | [못 맞춘 머지 알림](#못-맞춘-머지-알림)을 따른다 |
| `BOARD-AUTO` (모음) | 루프가 머지를 보드에 반영했다 | 없음. 틀렸으면 `orch board undo <항목>` 을 부른다 |
| `BOARD-LINK-HOLD` | 다른 세션이 머지한 PR 을 어느 항목에 붙일지 모른다 | 항목을 직접 고친다. 상관없는 PR 이면 `orch board ignore <항목> <PR>` 을 부른다 |
| `BOARD-PR-ROW-KEPT` | 계획에서 뺀 PR 이 아직 열려 있다 | PR 을 닫을지 정한다. 닫았으면 본문의 `--drop` 명령을 부른다 |
| `BOARD-PR-ROW-UNASSIGNED` | worker 가 맡은 PR 줄이 계획에서 빠졌다 | 본문의 `--assign` 명령으로 다시 배정한다 |
| `APPROVAL-EXPIRED` (모음) | 사용자가 누른 승인을 쓰지 않아 카드가 닫혔다 | 아직 필요하면 카드를 다시 올린다 |
| **띄우기 대기와 컴퓨터** | | |
| `LAUNCH-WAIT-STARTED` (모음) | 자리를 기다리던 worker 가 떴다 | 없음 |
| `LAUNCH-WAIT-LONG` (모음) | 30분째 worker 를 띄우지 못했다 | 없음. 급하면 본문 둘째 줄의 막는 이유를 해결한다 |
| `LAUNCH-WAIT-READY` | 자리는 났지만 루프가 대신 띄울 수 없다 | 본문의 명령을 그 Run 의 터미널에서 직접 부른다 |
| `LAUNCH-WAIT-FAILED` | 띄우기가 실패했다 | 본문 첫 줄의 이유를 고치고 다시 띄운다 |
| `LAUNCH-WAIT-UNKNOWN` | worker 가 떴는지 확인하지 못했다 | worker 목록에서 그 워크트리를 찾는다. 없을 때만 다시 띄운다 |
| `LAUNCH-WAIT-HANDOFF` | 다른 인스턴스로 넘기는 중이라 띄우지 않았다 | 없음. 넘기기를 그만뒀으면 다시 띄운다 |
| `HEAVY-SLOT-HELD` | 무거운 검사가 자리를 너무 오래 쥐고 있다 | [자리를 오래 쥔 검사](heavy-checks.md#자리를-오래-쥔-검사)를 따른다 |
| `DISK-LOW` | 디스크 여유가 설정값보다 적다 | `machine-cleanup` 스킬을 돌린다 |
| `LIMIT-CHECK` (모음) | 사용 한도에 걸린 지 한 시간이 지났다 | 풀렸으면 `orch worker limit-clear <제공자>` 를 부른다. [절차](replying.md#사용-한도-확인-알림) |
| **루프** | | |
| `DIGEST` | 모아 둔 알림 묶음이다 | 줄마다 이 표에서 찾는다 |
| `LOOP-UPDATED` (모음) | 루프가 새 플러그인으로 다시 떴다 | 사용자에게 `/reload-plugins` 를 쳐 달라고 한다 |
| `LOOP-UPDATE-FAIL` | 루프가 새 플러그인으로 뜨지 못해 옛것으로 돈다 | [플러그인을 갱신한 뒤](#플러그인을-갱신한-뒤)를 따른다 |
| `PLUGIN-UPDATE-FAIL` | 플러그인 자동 갱신이 실패했다 | 본문의 이유를 해결하고 플러그인을 직접 갱신한다 |
| `LOOP-RESTARTED` (모음) | 루프가 멈췄다가 다시 떴다. 본문은 멈춘 시각이다 | `orch status` 로 그 사이 놓친 일이 있는지 본다 |
| `LOOP-HANDLE-MOVED` | 다른 터미널이 이 Run 의 루프를 가져갔다 | 이 세션은 코디네이터 일을 멈춘다 |
| `LOOP-QUESTION-FENCED` | 루프가 이 Run 의 질문을 읽지 못한다 | 지금 코디네이터 터미널에서 본문의 명령을 부른다 |
| `MAIN-TAKEN` | 다른 Run 이 이 저장소의 메인을 넘겨받았다 | 이 세션은 그 저장소에 쓰는 명령을 멈춘다 |
| `NOT-MAIN` | 메인이 아닌 Run 이 이 저장소에 쓰는 orch 명령을 불렀다 | 본문의 명령과 이유를 읽고 지금 하는 일과 겹치는지 본다 |
| `WATCH-ERROR` (모음) | 루프의 한 단계가 실패했다. 세 번 이어지면 바로 온다 | 모아서 왔으면 없음. 바로 왔으면 본문의 이유를 고친다 |
| `HOOK-FAIL` | 저장소가 둔 `tick` 이벤트 핸들러가 실패했다 | [실패 줄 읽기](hooks.md#실패-줄-읽기)를 보고 핸들러를 고친다 |
| `NETWORK-DOWN`, `NETWORK-UP` (모음) | GitHub 연결이 끊겼다가 돌아왔다 | 없음 |
| `LEGACY-NOTICE` (모음) | 옛 버전의 루프가 전하지 못한 알림이다 | 본문의 알림 이름을 이 표에서 찾는다 |
| **기록과 모델** | | |
| `NIGHT-LOG` | 처리하지 않은 밤사이 기록이 있다 | `orch night morning` 을 부르고 [아침 처리](night-log.md#아침-처리)를 따른다 |
| `TEST-TIMES-SLOW` | 느린 테스트를 보드에 올렸다 | 항목 `test-speed-slow` 의 다음 단계를 정한다. 기록은 `orch test-times top` 으로 본다 |
| `TEST-TIMES-WEEKLY` (모음) | 한 주의 느린 테스트 목록이다 | 보드와 함께 사용자에게 보인다 |
| 제목 `스킬 개선 결과` (`FEEDBACK`) | 이 저장소가 낸 스킬 개선 후보의 결과다 | 없음 |
| `MODEL-NEW` | 새 모델이 나왔다 | 보드 항목 `model-new-<모델>` 을 사용자에게 묻는다 |
| `MODEL-TABLE-STALE` | 모델 표가 옛 세대를 가리킨다 | [새 모델과 새 세대](agent-selection.md#새-모델과-새-세대)대로 표를 고친다 |
| `MODEL-LIST-OLDER` | 읽은 모델 목록이 전보다 낡아 쓰지 않았다 | 설치된 Codex CLI 버전을 확인한다 |
| `MODEL-BOARD-FAIL` | 새 모델 항목을 보드에 쓰지 못했다 | 없음. 다음 확인 때 다시 쓴다. 되풀이되면 본문의 이유를 고친다 |
| **다른 저장소와 인스턴스** | | |
| 제목 `새 요청` (`REQUEST`) | 다른 저장소가 일을 요청했다 | [요청 받기](requests.md#요청-받기)대로 받을지 답한다 |
| 제목 `요청 답 없음` (`REQUEST-NO-ACK`) | 보낸 요청에 30분 동안 답이 없다 | [`requests.md`](requests.md) 를 보고 다시 보낼지 정한다 |
| 제목 `알림` (`REQUEST-NOTICE`) | 답이 필요 없는 알림이다 | 없음 |
| 제목 `요청 받음`, `요청 완료` (`REQUEST-ACCEPTED`, `REQUEST-DONE`) | 보낸 요청을 받았거나 끝냈다 | 없음 |
| 제목 `요청 보류`, `요청 거절`, `요청 실패` (`REQUEST-*`) | 보낸 요청이 진행되지 않는다 | 본문의 이유를 보고 다음 일을 정한다 |
| 제목 `요청 범위 변경` (`REQUEST-SCOPE-*`) | 범위를 바꾸자는 제안이나 그 답이다 | [승인한 범위 변경 전달하기](requests.md#승인한-범위-변경-전달하기)를 따른다 |
| `ISSUE-LEAK` | 이슈 글이 비공개 낱말 검사에 걸렸다 | 본문의 위치를 보고 글을 고친다 |
| `ISSUE-SKIP`, `ISSUE-ATTACH-REFUSED`, `ISSUE-PROJECT-FAIL`, `ISSUE-ORPHAN` | 이슈를 만들거나 연결하지 못했다 | 본문의 이유를 고치고 안내한 명령을 부른다 |
| `CLAIM-REFUSED` | 이미 다른 쪽이 맡은 이슈다 | 누가 맡았는지 확인한다 |
| 그 밖의 `ISSUE-*` | 이슈를 자동으로 처리한 결과다 | 없음. `ISSUE-ERROR` 가 되풀이되면 원인을 본다 |
| `DISTRIBUTE-HELD`, `DISTRIBUTE-CONFIG`, `DISTRIBUTE-NO-REPLY` | 원격 인스턴스로 일을 넘기지 못했다 | 본문의 이유를 [인스턴스 분배](instance-distribution.md)에서 찾아 고친다 |
| `DISTRIBUTED`, `DISTRIBUTE-RESENT`, `ADDRESS-NOTICE` | 원격 인스턴스로 일이나 주소를 보냈다 | 없음 |
| `HANDOFF-*` | 인스턴스끼리 기능을 넘기고 받은 결과다 | [맡음과 인계](instance-distribution.md#맡음과-인계)를 따른다 |
| `RELAY-*` | 인스턴스끼리 사용자 질문과 답을 주고받는다 | [원격 인스턴스가 전한 질문](replying.md#원격-인스턴스가-전한-질문)을 따른다 |

[일시 중지한 worker](replying.md#일시-중지와-재개) 에게는 이어 하라고 재촉하지 않는다.
그 worker 도 프로세스가 끝나거나, 모델 오류가 나거나, 사용 한도에 걸리면 위 알림이 온다.

### 답하지 않은 질문

`UNANSWERED` 본문의 질문마다 `orch worker send --dispatch <id> --reply-to <질문 id> --body "<답>"` 로 답한다.
방법은 [질문과 막힘에 답하기](replying.md#질문과-막힘에-답하기)에 있다.

아래 질문은 답해도 목록에 남는다. `orch question close <질문 id> --reason <이유>` 로 닫는다.

- 답이 `terminal_not_found` 로 실패했다. 질문한 터미널이 사라져 답할 곳이 없다.
- 다른 컴퓨터에서 온 질문에 이미 답했다. 이쪽에서는 답했는지 알 수 없다.

### 사라진 worker

1. 워크트리에서 `git status` 와 `git log` 로 끝난 커밋과 커밋하지 않은 변경을 확인한다. 변경은 버리지 않고 그대로 둔다.
2. 본문에 남은 프로세스의 PID 와 `kill` 명령이 있으면 그 PID 만 끈다.
3. `orch worker resume --dispatch <id>` 로 앞 세션을 이어 간다.
4. 이어지지 않으면 [끊긴 worker 다시 띄우기](launch.md#끊긴-worker-다시-띄우기)대로 지시서에 이어서 할 일을 적고 새로 띄운다.

같은 알림은 다시 오지 않으므로 받은 자리에서 처리한다.

### 사용 한도에 걸린 worker

1. 남은 커밋과 변경을 보고 지시서에 이어서 할 일을 적는다.
2. `orch worker relaunch --dispatch <id>` 를 부른다. 한도가 남은 다음 제공자로 같은 워크트리에서 다시 뜬다.
3. 무엇으로 바꿨는지 사용자에게 한 줄로 알린다. 묻지는 않는다(사용자 결정 2026-12-18).

쓸 제공자가 하나도 없다고 거부될 때만 풀리는 시각을 사용자에게 알린다.
Orca 가 같은 worker 에 대해 보낸 한도 경보에는 답하지 않는다. 답하면 worker 가 깨어나 다시 한도에 걸린다.
자세한 순서는 [`agent-selection.md`](agent-selection.md#사용-한도에-걸렸을-때) 에 있다.

### 머지 전에 온 완료 보고

PR 이 열려 있거나 아직 없는데 `worker_done` 이 오면, 루프가 같은 워크트리의 worker 에게 한 번 되돌리고 `DONE-RETURNED` 를 보낸다.
되돌리지 못했거나 두 번째로 일찍 끝냈으면 `DONE-SUSPECT` 가 온다.

1. 본문의 이유와 PR 상태를 확인한다.
2. 일이 남았으면 `orch worker continue --dispatch <id>` 를 부른다. 같은 지시서로 이어 맡는다.
3. 일시 중지한 worker 라고 적혀 있으면 다시 시작할 때까지 그대로 둔다.
4. 일이 끝났으면 [완료 검증](verification.md)대로 PR 이 MERGED 인지와 근거를 확인한다.

지시서에 `merge.by: human` 을 적은 PR 은 사람이 머지한다. 열린 채 `worker_done` 이 와도 정상이고 루프가 되돌리지 않는다.
그때는 MERGED 를 기다리지 않고 근거를 확인한 뒤 사용자에게 머지할 PR 을 알린다.
이때도 완료 기준이 `준비됨` 보고를 요구했는데 그 보고가 없으면 `DONE-SUSPECT` 가 온다.

PR 을 열지 않는 일은 지시서의 `permissions` 에 `pr-create` 를 적지 않는다.
그 worker 의 `worker_done` 은 첫 줄이 `완료:` 여야 정상 완료로 본다.

worker 가 보고 없이 턴을 끝냈다는 Orca 메시지(`Worker stopped without reporting`)에도 `orch worker continue` 를 부른다.
횟수 제한과 출력은 [이어 맡기는 절](replying.md#충돌과-리뷰-반영은-만든-worker-가-이어-받는다)에 있다.

### CI 실패 알림

`CI-FAILED` 본문은 `<실패한 검사>: <처리 결과>` 다.

| 처리 결과 | 할 일 |
| --- | --- |
| `보냈다` | 없음. 루프가 worker 에게 고치라고 보냈다 |
| `보내지 못했다(종료 코드 6)` | 없음. worker 가 사용 한도 화면이나 선택 창에 있다. 창이 닫히면 루프가 다시 보내고, 그 전에 worker 가 끝나면 다시 알린다 |
| `깨우지 못했다`, 그 밖의 `보내지 못했다`, `살아 있는 dispatch 없음` | 후속 지시서를 직접 보낸다 |
| `worker 목록을 읽지 못했다`, `Run id 없음` | 그 PR 의 worker 를 찾아 후속 지시서를 직접 보낸다 |
| 취소만 있음, `<기준 브랜치> 도 실패` | PR 의 잘못이 아니다. 원인을 따로 확인한다 |
| 리뷰 계정 한도 | worker 에게 고치라고 하지 않는다. 풀리는 시각을 보고, 급하면 직접 리뷰한다 |

### worker 없이 멈춘 항목

1. `orch board show <항목>` 으로 지금 단계를, `orch worker wait-list` 로 띄우기를 기다리는 일을 본다.
2. 같은 단계에 붙은 worker 나 열린 PR 이 있는지 확인한다.
3. 아래에서 맞는 일을 한다.

| 지금 상태 | 할 일 |
| --- | --- |
| worker 가 할 차례다 | 같은 턴에 띄운다 |
| 사건을 기다려야 한다 | `orch board step <항목> <번호> wait "<조건>"` 으로 이유를 남긴다 |
| 사용자 승인이 필요하다 | 단계를 `[ask]` 로 바꾸고 [보드 승인](replying.md#보드-승인)을 따른다 |
| 단계가 이미 끝났다 | 보드 상태를 맞춘다 |

## 못 맞춘 머지 알림

`BOARD-UNMATCHED <항목> PR #<번호>` 는 PR 이 머지됐지만, 그 머지를 가리키는 단계가 없어 남은 단계를 끝내지 못했다는 뜻이다.

| 항목 | 할 일 |
| --- | --- |
| 이 머지로 끝났어야 할 단계가 있다 | `orch board step <항목> <번호> text "<줄 전체>" --on "<PR> merge"` |
| 그런 단계가 없다 | `orch board add-step <항목> "<PR 이 한 일>" --on "<PR> merge"` |
| `stages` 필드가 있는 마일스톤 항목이다 | `--on` 을 붙이지 않는다. 사건 단계가 지워졌는지 확인하고 남은 단계를 직접 끝낸다 |

단계 글은 80자까지다. 이미 80자가 넘는 단계는 글을 줄여서 보낸다. 다음 보드 동기화가 그 단계를 끝낸다.

## 압축 뒤에 이어서 진행하기

대화가 압축되면 Claude Code 훅이 "압축 직후 orch 상태" 목록을 보여 준다. 진행 중인 항목, 답하지 않은 질문, 열린 승인이 들어 있다.

1. `orch status` 와 `orch doctor --run` 으로 루프가 살아 있는지 본다. `LOOP-DEAD` 면 `orch loop start` 를 부른다.
2. 목록의 항목마다 `orch board show <항목>` 으로 단계와 기다리는 조건을 다시 읽는다.
3. PR, worker, 답변의 지금 상태를 확인하고 다음 단계를 진행하거나 사용자에게 묻는다.

"개 더" 가 보이면 그 줄의 명령으로 나머지를 본다. 목록이 비었거나 나오지 않으면 `orch board list` 와 `orch status` 로 이어갈 일을 찾는다.

## 플러그인을 갱신한 뒤

상주 루프는 새 플러그인을 알아채고 스스로 다시 뜬다. 진행 중인 머지가 있으면 끝나기를 최대 60분 기다린다.

- `LOOP-UPDATED` 가 오면 사용자에게 `/reload-plugins` 를 쳐 달라고 한다. `orch status` 의 `LOOP-UPDATED-HELD` 줄도 같은 뜻이다.
- `LOOP-UPDATE-FAIL` 이 오면 그 Run 의 코디네이터 세션에서 `orch loop stop` 뒤 `orch loop start` 를 부른다. start 만 부르면 옛 루프가 남을 수 있다.
- 지금 버전은 `orch loop status` 의 `bundle=` 로 확인한다.

다른 Run 의 루프는 멈추지 않는다. `orch loop stop` 이 `LOOP-STOP-FOREIGN` 으로 거부하면 `LOOP-STOP-NOTIFY` 줄의 명령으로 그 코디네이터에게 알린다.
`--force` 는 사용자가 직접 멈추라고 했을 때만 쓴다.

새 플러그인이 망가져 `orch loop stop` 도 실행되지 않으면 직접 멈춘다.

1. orch 상태 폴더의 `state/loop.json` 에서 루프의 pid 를 읽는다.
2. `ps -p <pid>` 로 그 루프가 맞는지 확인한다.
3. `kill -TERM <pid>` 로 멈추고, 플러그인을 복구한 뒤 `orch loop start` 를 부른다.

## 세션을 끝낼 때

세션을 끝낼 때는 `orch session wrapup` 을 부른다. 끝난 워크트리와 브랜치를 정리하고, 이 Run 에 남은 일이 없으면 루프를 끈다.

1. 출력의 루프 상태와 종료 코드를 받아 둔다. `[오늘 끝낸 일]` 은 [세션 마무리](user-report.md#세션-마무리)대로 보인다.
2. 대화에서 아직 적지 않은 지식을 `orch knowledge add --criteria-checked` 로 기록한다. 없으면 없다고 보고에 남긴다.
3. 바로 `orch knowledge bundle` 을 부른다.
4. `KNOWLEDGE-BUNDLE` 이 나올 때만 [지식 후보 절차](knowledge-candidates.md#아침-묶음)대로 미리보기와 승인 카드를 만든다. 사용자가 승인한 뒤에만 보낸다.

후보가 없거나 보류만 있거나 내용이 같으면 카드 안내 없이 넘어간다.
묶음 준비나 카드 등록이 실패하면 이유를 따로 보고하고, 1에서 받은 루프 상태와 종료 코드를 그대로 쓴다.

루프 상태가 `BUSY`(종료 코드 3)이면 남은 일이 있어 루프를 끄지 않은 것이다.
남은 일을 사용자에게 보이고, 기다렸다 다시 부를지 강제로 끌지 [결정 질문](user-report.md#결정-질문)으로 묻는다.
사용자가 강제 종료를 고른 뒤에만 `--force` 를 붙인다. 이때도 루프만 꺼지고 worker 는 계속 돈다.

출력 형식은 `docs/data-schema.md` 의 "세션 마무리 출력" 절에 있다.

## 상태 확인과 옛 명령

**루프가 죽으면 알림이 오지 않는다.** 새 세션, 압축, 계정 전환 뒤에 `orch status` 와 `orch doctor --run` 으로 직접 확인한다.

| 출력 | 할 일 |
| --- | --- |
| `LOOP-DEAD` | `orch loop start` 를 부른다 |
| `LOOP-STALE` | 루프가 옛 플러그인으로 돈다. [플러그인을 갱신한 뒤](#플러그인을-갱신한-뒤)를 따른다 |

새 터미널에서 같은 Run 을 이어 가려면 `orca orchestration run-use` 로 Run 을 묶고 `orch loop start` 를 부른다.

| `orch loop start` 의 출력 | 할 일 |
| --- | --- |
| `LOOP-RESTARTED-HANDLE` | 없음. 루프가 새 터미널로 옮겨졌다 |
| `LOOP-REPLACE-HELD` | 앞 코디네이터가 아직 일한다. 이 세션은 맡지 않고 `LOOP-REBIND` 줄의 명령으로 Run 을 되돌린다 |

앞 코디네이터가 일하는데도 넘겨받을지는 사용자에게 묻는다.
사용자가 확인했을 때만 `orch loop start --take-over --confirmed "<사용자 답>"` 을 부른다.
코디네이터가 둘이면 질문을 놓치거나 답이 두 번 간다.
터미널 기록이 없는 옛 루프는 `orch loop stop` 뒤 `orch loop start` 로 다시 띄운다.

WAITER-LEFT 는 `orch doctor` 와 `orch loop start` 의 출력이다. 없어진 대기 명령의 프로세스가 남았다는 뜻이다. pid 를 확인하고 출력이 안내한 `kill` 명령으로 끝낸다.

`RETIRED` 와 종료 코드 2 가 나오면 없어진 명령이다. `orch wait` 는 부를 필요가 없다. Orca 가 깨운다.
`orch worker nudge` 대신 `orch worker send` 를, 화면을 볼 때는 `orch worker screen <터미널>` 을 쓴다.
