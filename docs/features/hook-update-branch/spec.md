# 머지 직전 검사가 base 합치기를 요구하면 큐가 합친 뒤 다시 머지한다

확인: 2026-11-30

## 목표

저장소의 before-merge 핸들러가 「base 를 다시 합쳐야 머지할 수 있다」 고 판정하면, 머지 큐가 그 PR 을 보류하지 않고 base 를 합친 뒤 CI 를 다시 기다려 머지한다.
지금은 이 판정이 거부(종료 코드 10)로만 전해져 PR 이 보류되고, 사람이나 다음 자동 머지가 다시 걸 때까지 26~95분이 걸렸다(fos-assistant 요청 20).

## 배경

- 큐의 겹침 판정(`skills/orch/scripts/core/overlap.ts` 의 `judge`)은 `docs_glob` 에 맞는 파일을 빼고 세어 「최신화 없이 바로 머지」 를 낸다.
  fos-assistant 의 `scripts/pr/merge-ready.sh` 는 docs 도 세어 종료 코드 11(다시 합치기 필요)을 낸다.
- fos-assistant 의 `.orch/hooks/before-merge.ts` 는 0 이 아닌 결과를 모두 10 으로 바꿔 낸다. 큐는 `HOOK-REJECT` 로 그 PR 을 보류한다(`skills/orch/scripts/queue/steps/merge.ts` 의 `beforeMerge`).
- 자동 머지는 같은 HEAD 를 다시 걸지 않는다(`skills/orch/scripts/loop/steps/auto-merge.ts` 의 `tried`). 그래서 보류된 PR 은 HEAD 가 바뀔 때까지 머지되지 않는다.
- 훅 종료 코드의 계약은 `skills/orch/scripts/lib/events.ts` 머리 주석과 `skills/orch/references/hooks.md` 가 소유한다. 지금은 0 통과, 10 거부, 그 밖은 `HOOK-FAIL` 이다.

## 범위

이번 범위(이 기능의 구현 PR 하나):

- before-merge 핸들러가 「base 합치기 요청」 을 낼 수 있는 새 결과와 그 계약.
- 머지 큐가 그 요청을 받으면 차례가 온 그 PR 에 base 를 합치고, CI 를 다시 기다린 뒤 before-merge 부터 다시 판정하는 동작.
- 요청이 되풀이될 때의 횟수 한도와 한도를 넘었을 때의 보류. 한도 보류를 자동 머지가 다시 걸지 않는 동작.
- `events.ts` 머리 주석, `references/hooks.md`, `docs/flow.md` 의 갱신.

범위 밖:

- 겹침 판정(`judge`)이 `docs_glob` 을 세는 방식. 사용자 결정(2026-11-30)으로 바꾸지 않는다. docs 만 겹치는 PR 까지 매번 CI 를 다시 돌게 되기 때문이다.
- fos-assistant 의 `before-merge.ts` 수정. 이 계약이 머지된 뒤 fos-assistant 코디네이터가 맞춘다.
- before-merge 이외 이벤트의 새 결과.

## 요구사항과 인수 조건

| ID | 요구사항 | 관측할 인수 조건 |
| --- | --- | --- |
| REQ1 | before-merge 핸들러가 정해진 방법으로 base 합치기를 요청할 수 있다 | 종료 코드 11 로 끝난 before-merge 핸들러의 결과가 거부, 실패와 다른 「합치기 요청」 으로 읽히고, 로그에 `HOOK-UPDATE before-merge <이유>` 한 줄이 남으며 `state/hooks.jsonl` 에 그 결과가 기록된다(임시 저장소 테스트) |
| REQ2 | 큐는 합치기 요청을 받은 PR 에 base 를 합치고 CI 를 다시 기다린 뒤 다시 판정한다 | 첫 before-merge 가 합치기를 요청하고 둘째가 통과하는 핸들러로, PR 이 보류 없이 MERGED 가 되고 그 사이 update-branch 가 한 번 불리며 before-merge 가 두 번 불린다(가짜 gh 테스트) |
| REQ3 | 합칠 때 충돌하면 지금의 충돌 처리와 같다 | update-branch 가 충돌로 실패하면 큐가 그 PR 을 충돌로 빼고 다음 PR 로 간다. 지금의 `Conflict` 흐름과 같은 줄과 알림이 나온다 |
| REQ4 | 요청이 되풀이되면 3번에서 멈춘다(DECISION2) | 늘 11 을 내는 핸들러로, update-branch 가 3번 불린 뒤 그 PR 이 보류되고 보류 이유에 합치기 요청이 한도를 넘었다는 문구와 핸들러의 마지막 이유가 들어간다 |
| REQ5 | 자동 머지와 직접 건 큐, 최신화 설정과 관계없이 같게 동작한다(DECISION3) | 상주 루프가 건 큐(`--continue-on-hold`)와 코디네이터가 직접 건 큐(`--stop-on-hold` 포함)에서 REQ2 의 테스트가 같은 결과를 낸다. 큐의 최신화 설정(`--require-up-to-date`)이 꺼져 있어도 같다 |
| REQ6 | 11 을 내지 않는 기존 핸들러는 동작이 유지된다(DECISION4) | 0, 10, 11 이 아닌 그 밖의 종료 코드를 내는 기존 before-merge 핸들러의 결과와 줄이 지금과 같다. before-merge 가 아닌 이벤트에서 11 은 지금처럼 `HOOK-FAIL` 이다 |
| REQ7 | 문서가 새 계약을 안내한다 | `events.ts` 머리 주석의 「종료 코드와 결과」, `references/hooks.md` 의 「실패 줄 읽기」 표, `docs/flow.md` 의 「갈래」 표에 합치기 요청의 값과 큐의 동작이 있다 |
| REQ8 | 한도를 넘겨 보류된 PR 은 자동 머지가 다시 걸지 않는다(DECISION13) | 한도 보류 뒤 큐가 합친 HEAD 로 PR 이 남아도 다음 틱의 자동 머지가 그 PR 을 걸지 않고 로그에 대기 이유를 남긴다. 그 브랜치에 큐가 합친 것이 아닌 새 커밋이 push 되면 다시 판정한다 |

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 합치기 요청의 표현과 값 | before-merge 핸들러의 종료 코드 11. 이유는 거부와 같이 stdout 의 마지막 빈 줄 아닌 줄이다 | 사용자 2026-11-30 | fos-assistant 판정 스크립트(`scripts/pr/merge-ready.sh`)가 같은 상황에 11 을 쓰고, 훅 결과를 종료 코드로만 읽는 지금 계약과 맞는다 |
| DECISION2 | 합친 뒤 다시 요청할 때의 횟수 한도 | 같은 PR 차례 안에서 3번까지 따르고 4번째 요청이면 보류한다 | 사용자 2026-11-30 | 기존 최신화의 기본 한도(3번, `update.ts`)와 같다 |
| DECISION3 | 자동 머지, 직접 건 큐, 최신화 설정별 동작 | 모두 같다. 어느 경로로 건 큐든, `--require-up-to-date` 가 꺼져 있어도 요청하면 합친다 | 사용자 2026-11-30 | 훅이 명시적으로 낸 요청이라 큐 설정보다 앞선다. 경로마다 다르면 원인 찾기가 어렵다 |
| DECISION4 | 기존 핸들러와 호환 | 설정 없이 바로 11 을 새 뜻으로 읽는다. 플러그인 변경 이력에 적어 알린다 | 사용자 2026-11-30 | 11 을 의도적으로 내는 기존 before-merge 핸들러가 없고, 다른 이벤트의 11 은 지금처럼 실패다 |
| DECISION5 | 겹침 판정을 저장소 판정에 맞출지 | 맞추지 않고 합치기 요청을 더한다 | 사용자 2026-11-30 | docs 만 겹치는 PR 도 매번 CI 를 다시 돌게 되기 때문이다 |
| DECISION6 | 합친 뒤 before-merge 를 다시 부를지 | 다시 부른다. 합치면 HEAD 가 바뀌어 같은 HEAD 에 한 번 내는 지금 규칙이 그대로 다시 부른다 | 작성자 | `merge.ts` 의 `readyToMerge` 가 HEAD 마다 before-merge 를 낸다 |
| DECISION7 | 앞지르기 시도 중에 요청을 받으면 | 그 PR 은 아직 준비되지 않은 것으로 보고 제 차례에 다시 본다 | 작성자 | 앞지르기는 base 최신화가 필요한 PR 도 같은 방법(`NotReady`)으로 넘긴다(`update.ts` 의 `bringUpToDate`) |
| DECISION8 | base 보다 뒤처지지 않은 PR 에 11 이 오면 | 합치지 않고 그 PR 을 보류한다. 이유는 `합치기 요청을 받았지만 base(<브랜치>) 보다 뒤처지지 않았다: <핸들러 이유>` 다 | 작성자 | 합칠 커밋이 없으면 update-branch 뒤 HEAD 가 바뀌지 않아 지금 코드도 멈춘다(`update.ts`). 같은 HEAD 로 다시 물어도 결과가 같다 |
| DECISION9 | 한도를 무엇으로 세나 | 훅의 합치기 요청만 센다. 큐 설정의 최신화(`--require-up-to-date`)가 한 합치기는 지금 한도를 따로 쓴다 | 작성자 | 사용자 답(DECISION2)이 「합치기 요청을 3번까지」 다. 기존 최신화 한도의 뜻을 바꾸지 않는다 |
| DECISION10 | 앞지르기를 허용한 차례에서 합친 뒤 | 기존 최신화와 같이 CI 대기를 미루고 뒤 PR 을 먼저 볼 수 있다. 차례로 돌아와도 같은 큐 실행 안에서는 횟수를 이어 센다 | 작성자 | 합친 뒤의 흐름을 기존 최신화와 하나로 둔다(`update.ts` 의 `Deferred`). 미뤄도 한도가 처음부터 다시 세지면 DECISION2 가 깨진다 |
| DECISION11 | 합치는 방법 | 기존 최신화와 같다. 계약 머리 자동 합치기(`contractMerged`)를 먼저 보고, 아니면 update-branch 를 부른다. 충돌은 REQ3 대로 처리한다 | 작성자 | 같은 PR 이 합치는 이유에 따라 다른 결과를 내지 않게 한다 |
| DECISION12 | 한도 보류의 출력 줄 | 지금 보류와 같은 `STOP <PR> HOOK-UPDATE 한도(3번)를 넘었다: <핸들러 이유>` 다. 합칠 때마다 `HOOK-UPDATE before-merge <이유>` 가 남는다 | 작성자 | 코디네이터와 자동 머지는 `STOP` 줄로 보류를 읽는다(`auto-merge.ts` 머리 주석 2). `HOOK-UPDATE` 로 거부와 구분된다 |
| DECISION13 | 한도를 넘겨 보류된 PR 을 자동 머지가 다시 걸지 | 다시 걸지 않는다. 그 PR 의 브랜치에 새 커밋이 push 되거나 코디네이터가 직접 큐를 걸 때까지 자동 머지가 건너뛴다 | 사용자 2026-11-30 | 한도는 main 이 너무 바쁘다는 신호라 사람이 본다. 합칠 때마다 HEAD 가 바뀌어 지금 규칙으로는 틱마다 다시 걸려 CI 를 계속 돈다 |

## 도메인 규칙 변경

도메인 규칙 변경 없음: 훅 종료 코드 계약은 `skills/orch/scripts/lib/events.ts` 머리 주석이 소유하고 이 기능이 그 원본을 고친다.
