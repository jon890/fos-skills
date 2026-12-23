# 이벤트 핸들러

orch 명령은 정한 시점에 저장소의 `<orch 루트>/hooks/<이벤트>.ts` 를 부른다(orch 루트는 기본 `.orch/`).
저장소 고유의 검사와 알림은 코어 명령을 고치지 않고 핸들러로 더한다. 입력 필드, 환경, 시간 제한, 종료 코드 해석은 `scripts/lib/coordinator/events.ts` 머리 주석이 설명한다.

## 이벤트 고르기

이벤트 이름, 내는 명령, 거부할 수 있는지는 아래 표와 이 절의 설명이 소유한다. 이름 목록의 원본은 `scripts/lib/coordinator/events.ts` 의 `EVENTS` 다.

- **동작을 막아야 하면 거부할 수 있는 이벤트를 고른다.** `before-` 로 시작하는 이벤트와 `verify-merged`, `worker-stalled` 다. 핸들러가 종료 코드 10 으로 끝나면 명령이 그 동작을 하지 않는다. `worker-stalled` 의 10 은 넘김이다. 코어가 코디네이터에게 `WORKER-STALLED` 를 알린다.
- **알리거나 기록만 하면 나머지 이벤트를 고른다.** 핸들러가 실패해도 코어 동작은 이어 간다.
- 파일 이름이 이벤트 이름과 한 글자라도 다르면 불리지 않는다. `orch-doctor` 가 그런 파일을 `UNKNOWN-HOOK <파일>` 로 알린다.
  `hooks/` 바로 아래만 본다. 핸들러가 import 하는 모듈은 `hooks/lib/` 같은 하위 폴더에 둔다.

| 내는 명령 | 이벤트 |
| --- | --- |
| `launch-worker.ts` | `before-launch`, `worker-launched` |
| `send-to-worker.ts` | `worker-launched` |
| `orch doctor --run` | `session-resume` |
| `notify-conflicts.ts` | `pr-conflict` |
| `merge_queue.ts`(`merge-with-finish.ts` 가 건 것 포함) | `before-merge`, `verify-merged`, `after-merge`, `after-queue` |
| `finish-pr.ts` | `after-deploy` |
| `cleanup-sweep.ts` | `before-cleanup`, `after-cleanup` |
| `orch-loop.ts`(상주 루프) | `worker-question`, `decision-pending`, `worker-done`, `worker-lost`, `worker-stalled`, `tick`, `ci-passed`, `ci-failed`, `pr-conflict` |
| 아직 없다. 핸들러를 두어도 불리지 않는다 | `ci-missing` |

핸들러는 stdin 으로 JSON 객체 하나를 받는다. 공통 필드와 이벤트별 필드는 `scripts/lib/coordinator/events.ts` 머리 주석의 「공통 필드」 와 「이벤트별 필드」 가 소유한다.
환경 변수와 작업 디렉터리는 `scripts/lib/coordinator/events.ts` 머리 주석의 「핸들러」 와 「환경」 이 소유한다.

## 핸들러 쓰기

stdin 으로 JSON 객체 하나를 받는다. 새 worker 를 막는 `.orch/hooks/before-launch.ts` 예시다.

```ts
import { readFileSync } from 'node:fs'

const input = JSON.parse(readFileSync(0, 'utf8'))
if (input.branch?.startsWith('release/')) {
  console.log(`${input.branch} 는 사람이 직접 작업한다`)
  process.exit(10)
}
```

- **거부는 종료 코드 10 이고 이유는 stdout 의 마지막 줄이다.** 1 은 node 가 잡지 않은 예외에 내는 값이라 거부로 읽지 않는다.
- 타입 제거가 지우는 문법만 쓴다.
- `orca` 와 `gh` 는 `ORCA`, `GH` 환경 변수로, orch 명령은 `node "$ORCH_BIN" <묶음> <동작>` 으로 부른다.
  <!-- orch-compat -->
  옛 `$ORCH_SCRIPTS/<이름>.ts` 꼴은 파일이 없어 깨진다. doctor 가 `DIRECT-PATH` 로 알린다.
- `decision-pending` 핸들러를 두면 기본 핸들러(`scripts/handlers/decision-pending.ts`)를 대체한다. 묻기를 요청할 뿐 사용자의 답을 대신 정하지 않고, 전달했을 때만 0 으로 끝낸다.

### 멈춘 worker 다시 시도시키기

핸들러가 없으면 코어가 모델 오류로 멈춘 worker 에게 "계속 진행해" 를 보낸다(`pipeline.stall_error_retries`, 기본 3, 0 이면 끈다).
횟수나 보내는 말을 저장소가 달리 정할 때만 `.orch/hooks/worker-stalled.ts` 를 둔다. 핸들러가 있으면 코어 기본은 돌지 않는다. 판정 기준은 `scripts/loop/steps/stalls.ts` 머리 주석의 "멈춤 확인" 이 설명한다.

- 0 으로 끝나면 코디네이터를 깨우지 않고, 넘길 때는 10 으로 끝낸다.
- 횟수는 dispatch 수명 전체가 아니라 멈춤마다(입력의 `since`) 센다.
- 지시는 `orch worker send` 로 보낸다.

## 실패 줄 읽기

핸들러의 stdout 과 stderr 는 줄마다 `[hook <이벤트>] ` 를 붙여 명령의 stdout 에 섞인다. 결과는 아래 줄 하나로 낸다. 통과면 줄이 없다.

| 줄 | 뜻 | 할 일 |
| --- | --- | --- |
| `HOOK-REJECT <이벤트> <이유>` | 핸들러가 10 으로 거부했다 | 이유를 읽고 조건을 고친 뒤 같은 명령을 다시 부른다 |
| `HOOK-UPDATE before-merge <이유>` | before-merge 핸들러가 11 로 base 를 다시 합쳐 달라고 요청했다. 이유는 거부와 같이 stdout 의 마지막 줄이다 | 할 일이 없다. 머지 큐가 base 를 합치고 CI 를 다시 기다린 뒤 before-merge 부터 다시 판정한다 |
| `STOP <PR> HOOK-UPDATE 한도(3번)를 넘었다: <이유>` | 큐 실행 하나에서 같은 PR 의 합치기 요청을 3번 따랐는데 또 요청했다. base 가 계속 움직인다는 신호다 | 상주 루프는 그 HEAD 를 다시 걸지 않는다. 사람이 상황을 본 뒤 큐를 직접 걸거나 새 커밋을 push 한다 |
| `HOOK-FAIL <이벤트> <종료 코드>` | 핸들러가 0, 10 이 아닌 값으로 끝났다. before-merge 의 11 은 위의 합치기 요청이고, 다른 이벤트의 11 은 여기다. 시그널로 죽으면 128 더하기 신호 번호다 | 바로 위의 `[hook <이벤트>]` 줄에서 예외를 찾아 핸들러를 고친다 |
| `HOOK-FAIL <이벤트> timeout` | 시간 제한을 넘겼다 | 핸들러를 줄이거나 `orch config set hooks.timeouts.before-merge 1800 --json` 으로 시간 제한(초)을 늘린다. 이벤트 이름과 초는 상황에 맞춘다 |
| `HOOK-FAIL <이벤트> lock` | 같은 이벤트의 앞 실행이 잠금을 놓지 않았다 | 앞 실행이 끝난 뒤 다시 부른다 |

거부할 수 있는 이벤트에서는 `HOOK-FAIL` 도 거부처럼 멈춘다. 모르는 실패로 머지하거나 지우지 않기 위해서다.
나머지 이벤트에서 명령의 종료 코드에 반영하는지는 `docs/features/orch/orch-events/flow.md` 「핸들러 결과에 따른 동작」 이 소유한다.
지난 실행은 `<orch 루트>/state/hooks.jsonl` 에 한 줄씩 남는다.

## 옛 설정 칸 옮기기

`orch doctor` 가 지운 설정 칸을 알리면 `orch doctor migrate-hooks` 로 옮긴다. 옮긴 뒤 만든 핸들러를 열어 옛 명령이 그대로 들었는지 보고, 공개 저장소에 올리면 안 되는 값이 없는지 본 뒤 커밋한다.

## 가드가 막는 호출

핸들러의 PATH 맨 앞에는 `orca`, `gh` shim 이 있어 아래 호출을 종료 코드 126 으로 막는다. 판정은 `scripts/lib/guard/guard.ts` 머리 주석이 정한다.

- `orca terminal send`. worker 에게는 `orch worker send` 로 보낸다
- `gh pr merge`, `gh pr update-branch`, `gh pr ready` 와 같은 일을 하는 API. 머지와 base 합치기는 코어가 한다

가드는 보안 경계가 아니다. 일부러 부르면 우회된다([ADR-013](../../../docs/adr/013-orch-worker-stalled.md)).

## 플러그인이 등록한 훅

핸들러와 별개로 플러그인이 에이전트의 셸 호출을 검사한다. 막히면 그 거절 문구를 따르고, 판정과 예외는 각 파일 머리 주석이 설명한다. Claude 의 Bash 호출은 진입점 `hooks/bash-gate.ts` 가 걸릴 수 있는 규칙만 골라 돌린다. 규칙이 여럿 걸리면 거절 하나에 안내 글이 모두 담긴다. Codex 에는 완료 보고 검사와 턴 종료 검사만 등록한다([ADR-007](../../../docs/adr/007-codex-manifest-without-hooks.md)).

- 커밋 제목 검사(`hooks/block-broken-commit-subject.ts`)
- worker 의 완료 보고 검사와 기다리는 중 턴 종료 검사(`block-idle-stop.ts`)
- 직접 머지 거부(`hooks/block-direct-merge.ts`)
- 워크트리 자리 검사와 만들기(`hooks/block-worktree-path.ts`, `hooks/worktree-create.ts`)
