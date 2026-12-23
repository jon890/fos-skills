# 머지 직전 검사의 base 합치기 요청 기술 설계

스펙: [spec.md](spec.md)

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | `lib/events.ts` 가 합치기를 받는 이벤트(지금은 before-merge 하나)에서 종료 코드 11 을 새 결과 `update` 로 읽고 `HOOK-UPDATE <이벤트> <이유>` 줄과 `hooks.jsonl` 기록을 남긴다 |
| REQ2 | `queue/steps/merge.ts` 의 `beforeMerge` 가 `update` 를 받으면 `PR:명령` 을 돌리지 않고 `'update'` 를 돌려준다. `readyToMerge` 가 `queue/steps/update.ts` 의 새 함수 `mergeForHook` 을 부른다. 한 번 합치고 새 HEAD 를 기다린 뒤 루프가 체크 대기부터 다시 돈다. HEAD 가 바뀌었으므로 before-merge 와 `PR:명령` 이 새 HEAD 에서 다시 난다 |
| REQ3 | `mergeForHook` 은 기존 최신화에서 떼어 낸 `mergeBaseOnce` 를 쓴다. 계약 머리 자동 합치기, update-branch, 충돌 판정이 지금 코드 그대로라 충돌은 `Conflict` 로 간다 |
| REQ4 | 횟수는 큐 실행 하나의 `StepState.hookUpdates`(PR 번호에서 횟수로)에 둔다. 넷째 요청이면 한도 보류 기록(아래 「한도 보류 기록」)에 PR 과 HEAD 를 쓰고 `HOOK-UPDATE-LIMIT <PR> <HEAD>` 줄을 낸 뒤 `STOP <PR> HOOK-UPDATE 한도(3번)를 넘었다: <이유>` 로 보류한다 |
| REQ5 | `mergeForHook` 은 `--require-up-to-date`, `--up-to-date-when`, `--stop-on-hold` 를 보지 않고, 합친 뒤 대기를 미루지 않는다(DECISION8). 미룸은 자동 머지 경로에서만 켜지므로 미루면 경로마다 결과가 달라진다. 한도 보류 기록도 큐가 쓰므로 누가 건 큐든 같다 |
| REQ6 | 11 을 `update` 로 읽는 것은 이벤트 표의 `updatable` 이 켜진 이벤트뿐이다. 나머지 이벤트의 11 과 before-merge 의 0, 10, 그 밖의 값은 지금 판정 그대로다 |
| REQ7 | 계약 원본(`events.ts` 머리 주석), 큐 출력 계약(`queue/merge_queue.ts` 머리 주석의 before-merge 와 「보류」), 루프 동작(`loop/steps/auto-merge.ts`, `loop/steps/refresh.ts` 머리 주석), 안내 문서(`references/hooks.md`, `docs/flow.md`, `docs/data-schema.md`)를 같은 PR 에서 고친다 |
| REQ8 | 큐가 쓴 한도 보류 기록을 상주 루프가 읽기만 한다. 자동 머지는 기록의 HEAD 가 지금 HEAD 와 같은 PR 을 걸지 않는다. 루프의 최신화(refresh)도 그 PR 에 update-branch 나 worker 합치기 지시를 보내지 않는다. HEAD 가 다르면 새 push 로 보고 다시 판정한다 |

## 책임과 경계

| 모듈 | 맡는 것 |
| --- | --- |
| `lib/events.ts` | 종료 코드 11 의 해석, `HOOK-UPDATE` 줄, 기록. 이벤트마다 합치기 요청을 받는지(`updatable`)는 `EVENTS` 표가 소유한다 |
| `queue/steps/merge.ts` | before-merge 결과를 읽고 `update` 면 합치기를 맡긴다. 거부와 실패 처리는 그대로다 |
| `queue/steps/update.ts` | 합치기 한 번(`mergeBaseOnce`), 훅 요청의 횟수 한도와 「뒤처지지 않음」 보류(`mergeForHook`) |
| `queue/steps/model.ts` | `StepState.hookUpdates`, `Pr.hookMergedHead`, 한도 값 `HOOK_UPDATE_LIMIT = 3` |
| `queue/steps/gate.ts` | `loadPr` 이 `Pr.hookMergedHead` 를 null 로 채운다 |
| `lib/hook-update-limit.ts`(새) | 한도 보류 기록 파일의 형식, 읽기, 쓰기. 머리 주석이 형식을 소유한다 |
| `queue/steps/update.ts`, `queue/steps/merge.ts` | 한도 보류 기록 쓰기(한도 보류 때)와 지우기(그 PR 을 머지했을 때) |
| `loop/steps/auto-merge.ts`, `loop/steps/refresh.ts` | 한도 보류 기록 읽기. 쓰지 않는다 |
| `core/merge-readiness.ts` | 자동 머지 판정 표의 `attempted` 조건이 한도 보류 HEAD 도 막는다 |

의존 방향은 바뀌지 않는다. 기록은 큐가 쓰고 루프는 읽는다. `state/queue-turn/` 과 같은 방향이다.

## 인터페이스와 데이터

### 이벤트 결과

- `EventSpec` 에 `updatable: boolean` 을 더한다. `before-merge` 만 true 다.
- `FireResult.result` 에 `'update'` 를 더한다. 코드는 `UPDATE_CODE = 11` 이다.
- 판정 순서는 아래와 같다. 이유는 거부와 같이 stdout 의 마지막 빈 줄 아닌 줄이고, 없으면 `(이유 없음)` 이다.

| 종료 코드 | 이벤트 | 결과 | 줄 |
| --- | --- | --- | --- |
| 10 | 거부할 수 있는 이벤트 | reject | `HOOK-REJECT <이벤트> <이유>` |
| 11 | `updatable` 이벤트 | update | `HOOK-UPDATE <이벤트> <이유>` |
| 11 | 그 밖 | fail | `HOOK-FAIL <이벤트> 11` |

- `hooks.jsonl` 의 `result` 에 `update` 가 새 값으로 들어온다. 계약 버전(`version`)은 올리지 않는다. 입력 필드를 빼거나 뜻을 바꾸지 않았기 때문이다.

### 큐의 흐름

```text
readyToMerge 루프
  bringUpToDate(체크 대기, 설정의 최신화)
  게이트, 겹침, 사본 검사
  HEAD 가 처음이면 beforeMerge
    update → PR:명령 은 건너뛰고 'update' 를 돌려준다
  'update' 면 mergeForHook(이유)
      quick(앞지르기 시도)    → NotReady('훅이 base 합치기를 요청했다')   [스펙 DECISION7]
      hookUpdates[n] >= 3      → 한도 보류 기록, HOOK-UPDATE-LIMIT 줄, STOP  [REQ4]
      behind_by == 0           → STOP 뒤처지지 않았다                       [스펙 DECISION8]
      hookUpdates[n] += 1
      mergeBaseOnce(미루지 않음) → Conflict 또는 p.ph 갱신
      p.hookMergedHead = p.ph
    → 루프 처음으로(continue)
```

- `mergeBaseOnce` 는 지금 `bringUpToDate` 의 「`refuseWhenStopping` 부터 `p.ph = next` 까지」 를 옮긴 함수다. 미룸(`Deferred`)은 `bringUpToDate` 에 남아 기존 최신화에만 쓴다.
- `HOOK-UPDATE-LIMIT` 줄은 시각 없이 `out()` 으로 낸다. `log()` 의 시각 접두는 짧은 출력에서 버려진다(`queue/steps/runtime.ts`). 이 줄은 사람이 읽는 표시이고 루프는 기록 파일을 읽는다.
- `p.hookMergedHead` 가 지금 HEAD 와 같으면 `bringUpToDate` 가 `waitChecks` 의 `noChecksStop` 을 끈다. 합친 직후의 새 HEAD 에는 체크가 아직 붙지 않았을 수 있어서다. 기존 최신화의 둘째 바퀴(`rounds > 0`)와 같은 대기다.
- 횟수는 큐 실행 하나에서 PR 마다 이어 센다. 큐 끝의 재판정(`retryItems`)으로 다시 볼 때도 이어 센다. 스펙 DECISION2 의 「같은 PR 차례」 를 이 범위로 읽는다.
- 한도 보류와 「뒤처지지 않음」 보류는 `Stop` 이고 `retryable` 이 아니다. 큐 끝의 재판정(`retryItems`)에서 다시 보지 않는다.

### 한도 보류 기록

`state/hook-update-limit.json` 을 새로 둔다. PR 번호에서 `{"head", "at", "reason"}` 로 간다. 머지 큐가 쓰고, 옆 파일에 쓴 뒤 rename 한다. 없거나 깨졌으면 빈 기록이다.

| 때 | 누가 | 동작 |
| --- | --- | --- |
| 한도 보류 | 머지 큐 | 그 PR 의 항목을 지금 HEAD 로 쓴다 |
| 그 PR 을 머지 | 머지 큐 | 그 PR 의 항목을 지운다 |
| 자동 머지 판정 | 상주 루프 | 항목의 head 가 이번 틱의 HEAD 와 같으면 `auto.updateLimited` 를 true 로 넘긴다. `attempted` 조건이 `base 합치기 요청 한도로 보류한 HEAD` 이유를 내고 `AUTO-MERGE-WAIT` 로 남는다 |
| 최신화 판정 | 상주 루프 | 같은 조건이면 `REFRESH-WAIT #<PR> base 합치기 요청 한도로 보류했다` 를 쓰고 넘어간다. update-branch 도, worker 합치기 지시도 하지 않는다 |

- HEAD 가 다른 항목은 루프가 무시한다. 지우지는 않는다. 쓰는 쪽을 큐 하나로 둔다.
- 닫힌 PR 의 항목은 남는다. 한도 보류는 드물고 항목이 작아 정리 규칙을 두지 않는다. `docs/data-schema.md` 에 그렇게 적는다.
- 코디네이터가 직접 건 큐는 이 기록을 읽지 않는다. 사람이 다시 거는 길을 막지 않는다(스펙 DECISION13).

## 실패와 일관성

- **배포 순서:** 플러그인이 먼저 나가야 fos-assistant 훅의 11 이 합치기로 읽힌다. 훅을 먼저 고쳐도 옛 플러그인은 11 을 `HOOK-FAIL` 로 보고 보류한다. 지금 거부와 결과가 같아 어느 순서든 안전하다.
- **합치는 사이 HEAD 경쟁:** update-branch 에는 지금처럼 `expectedHead` 를 넘긴다. 그 사이 worker 가 push 했으면 GitHub 가 거부하고 `update-branch 실패` 로 보류한다.
- **큐 잠금과 중지 신호:** `mergeBaseOnce` 앞의 `refuseWhenStopping` 이 그대로 있다. 합친 뒤 머지 직전의 잠금 확인도 지금 자리에서 다시 돈다.
- **기록을 쓰지 못할 때:** 큐는 경고 한 줄을 내고 보류는 그대로 한다. 루프는 지금 규칙(HEAD 가 바뀌면 다시 건다)으로 돌아간다. 큐 하나당 합치기 3번이 한도라 비용이 끝없이 늘지 않는다.
- **한도가 아닌 보류:** 훅 요청으로 합친 뒤 거부나 「뒤처지지 않음」 으로 보류되면 지금 HEAD 는 자동 머지의 `tried` 에 없다. 다음 틱에 큐가 한 번 더 걸릴 수 있다. 합칠 것이 없어 CI 는 다시 돌지 않고 보류 알림이 한 번 더 갈 뿐이라 받아들인다.
- **횟수의 범위:** 큐 실행 하나 안에서 센다. 사람이 큐를 다시 걸면 처음부터 센다. 사람이 판단해 건 것이기 때문이다.
- **큐 끝 재판정 중의 요청:** 재판정(`retryItems`)은 CI 대기 합계가 PR 마다 최대 5분이다. 그때 합치기 요청을 받으면 합친 뒤 새 CI 를 5분만 기다리고, 넘으면 체크 대기 초과로 보류된다. 큐 설정의 최신화가 재판정에서 합칠 때와 같은 제약이라 따로 다루지 않는다. 보류된 PR 은 다음 큐에서 다시 본다(구현 PR 리뷰 2026-12-01)

## 검증 전략

| 요구사항 | 경계 | 환경 |
| --- | --- | --- |
| REQ1, REQ6 | `fire` 단위 테스트(`tests/lib-events.spec.ts`). before-merge 의 0, 10, 11, 12 와 다른 거부 이벤트의 11 | 임시 저장소 |
| REQ2, REQ3, REQ5 | 머지 큐 통합 테스트(`tests/merge-queue.spec.ts` 의 가짜 gh). 첫 호출 11, 둘째 0 인 핸들러. `--stop-on-hold`, `--require-up-to-date` 유무, 충돌 응답 | 임시 저장소와 가짜 gh |
| REQ4, 스펙 DECISION8, DECISION10 | 같은 테스트에서 늘 11 인 핸들러, `behind_by` 0 응답, 앞지르기 허용 큐 | 같다 |
| REQ8 | 자동 머지와 최신화 단계 테스트(`tests/loop-steps.spec.ts`). 한도 보류 기록이 있는 PR 의 같은 HEAD 와 다른 HEAD, 직접 건 큐가 쓴 기록 | 임시 상태 폴더 |
| REQ7 | 문서 검사(`check-skill-docs`, 저장소 테스트)와 리뷰 | CI |

실제 GitHub 저장소에서의 확인은 fos-assistant 가 훅을 고친 뒤 그쪽 머지 로그에 `HOOK-UPDATE` 와 `MERGED` 가 이어 나오는지로 본다. 이 저장소의 PR 범위 밖이다.

## 도메인 규칙

스펙에 도메인 규칙 변경이 없다. 훅 종료 코드 계약의 원본은 `lib/events.ts` 머리 주석이고, 이 설계는 그 원본을 고친다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 11 을 받는 이벤트를 정하는 자리 | `EVENTS` 표의 `updatable` 칸 | 작성자 | 거부 가능 여부(`rejectable`)도 같은 표가 소유한다. 다른 이벤트에 넓힐 때 표 한 칸만 바꾼다 |
| DECISION2 | 횟수를 두는 자리 | `StepState.hookUpdates` | 작성자 | `Pr` 값은 기존 최신화의 미룸이나 큐 끝 재판정으로 그 PR 을 다시 볼 때 새로 만들어져 횟수가 사라진다(`select.ts` 의 `attempt`, `processPr`) |
| DECISION3 | 합치기 코드 | 기존 최신화에서 `mergeBaseOnce` 를 떼어 함께 쓴다 | 작성자 | 계약 머리 합치기, 충돌, HEAD 대기를 두 벌로 두지 않는다(스펙 DECISION11) |
| DECISION4 | 합친 직후의 체크 대기 | 체크가 없어도 바로 멈추지 않고 붙기를 기다린다 | 작성자 | 지금 코드는 차례 첫 확인에서 체크가 하나도 없으면 멈춘다(`checks.ts` 의 `noChecksStop`). 필수 체크 이름이 없는 큐에서는 합친 HEAD 가 그렇게 멈출 수 있다. 기존 최신화의 둘째 바퀴와 같은 대기로 둔다 |
| DECISION5 | 큐와 루프 사이의 한도 보류 전달 | 큐가 쓰는 기록 파일 `state/hook-update-limit.json` 을 루프가 읽는다 | 작성자 | 루프는 자기가 건 큐의 로그만 읽어, 로그 줄로 전하면 코디네이터가 직접 건 큐의 한도를 모른다. 큐가 쓰고 루프가 읽는 방향은 `state/queue-turn/` 과 같다 |
| DECISION6 | 자동 머지에서 막는 조건 | 판정 표의 `attempted` 조건을 넓힌다 | 작성자 | 「이 HEAD 는 다시 걸지 않는다」 는 같은 뜻이다. 조건을 새로 만들면 출력 순서와 대기 문구 표를 따로 맞춰야 한다 |
| DECISION7 | ADR | 남기지 않는다 | 작성자 | 기존 이벤트 계약에 값 하나를 더한 것이고 선택 이유는 스펙 결정 표에 있다. 현재 규칙의 원본은 `lib/events.ts` 머리 주석이다 |
| DECISION8 | 훅 요청으로 합친 뒤 대기를 미룰지 | 미루지 않는다 | 작성자 | 미룸은 자동 머지 경로에서만 켜진다. 미루면 뒤 PR 이 docs 만 겹쳐 먼저 머지되고, 돌아온 차례에서 훅이 또 합치기를 요청해 횟수를 쓴다. 스펙 DECISION10 을 이 설계 결정으로 고친다 |
