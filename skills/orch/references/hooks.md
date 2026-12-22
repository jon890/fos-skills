# 이벤트 핸들러

orch 명령은 정한 시점에 저장소의 `<orch 루트>/hooks/<이벤트>.ts` 를 부른다. orch 루트는 기본 `.orch/` 이고 `ORCH_DIR` 로 옮긴다.
저장소 고유의 검사와 알림을 코어 명령을 고치지 않고 더하는 자리다.
핸들러 찾기, 잠금, 시간 제한, 실행 기록, 종료 코드 해석은 `scripts/lib/coordinator/events.ts` 머리 주석이 소유한다.

## 이벤트 고르기

이벤트 이름, 내는 명령, 거부할 수 있는지는 아래 표와 이 절의 설명이 소유한다. 이름 목록의 원본은 `scripts/lib/coordinator/events.ts` 의 `EVENTS` 다.

- **동작을 막아야 하면 거부할 수 있는 이벤트를 고른다.** `before-` 로 시작하는 이벤트와 `verify-merged`, `worker-stalled` 다. 핸들러가 종료 코드 10 으로 끝나면 명령이 그 동작을 하지 않는다. `worker-stalled` 의 10 은 넘김이다. 코어가 코디네이터에게 `WORKER-STALLED` 를 알린다.
- **알리거나 기록만 하면 나머지 이벤트를 고른다.** 핸들러가 실패해도 코어 동작은 이어 간다.
- 파일 이름이 이벤트 이름과 한 글자라도 다르면 불리지 않는다. `orch-doctor` 가 그런 파일을 `UNKNOWN-HOOK <파일>` 로 알린다.
  `hooks/` 바로 아래만 본다. 핸들러가 import 하는 모듈은 `hooks/lib/` 같은 하위 폴더에 둔다.

| 내는 명령 | 이벤트 |
| --- | --- |
| `launch-worker.ts` | `before-launch`, `worker-launched` |
| `orch doctor --run` | `session-resume` |
| `notify-conflicts.ts` | `pr-conflict` |
| `merge_queue.ts`(`merge-with-finish.ts` 가 건 것 포함) | `before-merge`, `verify-merged`, `after-merge`, `after-queue` |
| `finish-pr.ts` | `after-deploy` |
| `cleanup-sweep.ts` | `before-cleanup`, `after-cleanup` |
| `orch-loop.ts`(상주 루프) | `worker-question`, `decision-pending`, `worker-done`, `worker-lost`, `worker-stalled`, `tick`, `ci-passed`, `ci-failed`, `pr-conflict` |
| 아직 없다. 핸들러를 두어도 불리지 않는다 | `ci-missing` |

핸들러는 stdin 으로 JSON 객체 하나를 받는다. 공통 필드와 이벤트별 필드는 `scripts/lib/coordinator/events.ts` 머리 주석의 「공통 필드」 와 「이벤트별 필드」 가 소유한다.
환경 변수와 작업 디렉터리는 `scripts/lib/coordinator/events.ts` 머리 주석의 「핸들러」 와 「환경」 이 소유한다.

## 핸들러 예시

### 사용자 결정 요청 바꾸기

`decision-pending` 은 기본 핸들러(`scripts/handlers/decision-pending.ts`)가 있는 이벤트다. 새 사용자 결정을 현재 코디네이터에게 「정할 것 묻기」 로 넣고, 재시도는 [`waiting.md`](waiting.md) 의 「새 사용자 결정을 놓치지 않기」 가 소유한다. 저장소에 `.orch/hooks/decision-pending.ts` 를 두면 기본 핸들러를 대체한다. 입력 필드는 `events.ts` 머리 주석이 소유한다. 이 핸들러는 묻기를 요청할 뿐 사용자의 답을 대신 정하지 않고, 전달했을 때만 0 으로 끝난다.
사용자 결정은 `decision-pending` 만 코디네이터를 깨우고, `worker-question` 은 기술 질문과 일반 escalation 만 맡는다.

동시에 도는 worker 가 상한에 이르렀으면 새 worker 를 띄우지 않는 `before-launch` 핸들러다. `.orch/hooks/before-launch.ts` 에 둔다.

```ts
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const LIMIT = 4
const input = JSON.parse(readFileSync(0, 'utf8'))
if (!input.run) process.exit(0)

// worker-list 는 한 페이지가 100개다. 첫 페이지만 읽으면 오래된 worker 를 놓친다
type Worker = { dispatchStatus?: string; workerState?: string; terminalState?: string; resource?: { releaseState?: string } }
const workers: Worker[] = []
let cursor = ''
do {
  const args = ['orchestration', 'worker-list', '--run', input.run, '--limit', '100', '--json', ...(cursor ? ['--cursor', cursor] : [])]
  const result = JSON.parse(execFileSync(process.env.ORCA ?? 'orca', args, { encoding: 'utf8' })).result
  workers.push(...(result.workers ?? []))
  cursor = result.page?.nextCursor ?? ''
} while (cursor)
// 끊기거나(abandoned, failed, stopped) 터미널을 반납한(released) worker 는 살아 있지 않다. 판정은 lib/worker/worker-state.ts 의 isLive 와 같다
const isLive = (w: Worker) =>
  ['working', 'ready'].includes(w.workerState ?? '') ||
  (['pending', 'dispatched', 'running'].includes(w.dispatchStatus ?? '') &&
    !['abandoned', 'failed', 'stopped'].includes(w.workerState ?? '') &&
    w.terminalState !== 'released' &&
    w.resource?.releaseState !== 'released')
const live = workers.filter(isLive)
if (live.length >= LIMIT) {
  console.log(`동시 worker ${live.length}개가 상한 ${LIMIT}개에 이르러 ${input.branch} 를 띄우지 않는다`)
  process.exit(10)
}
```

- **거부는 종료 코드 10 이다.** 1 은 node 가 잡지 않은 예외에 내는 값이라 거부로 읽지 않는다.
- **거부 이유는 stdout 의 마지막 줄이다.** 명령이 그 줄을 `HOOK-REJECT before-launch <이유>` 로 옮겨 낸다.
- **타입 제거가 지우는 문법만 쓴다.** 핸들러도 `node --disable-warning=ExperimentalWarning` 으로 뜬다. 문법 규칙은 `docs/code-architecture.md` 「저장소 실행 규칙」 이 소유한다.
- **`orca` 와 `gh` 는 `ORCA`, `GH` 환경 변수로 부른다.** 그 값이 아래 「가드가 막는 호출」 의 shim 이다.

### 멈춘 worker 다시 시도시키기

**저장소에 `worker-stalled` 핸들러가 없으면 코어가 모델 오류(`state` 가 `error`)로 멈춘 worker 에게 멈춤마다 「계속 진행해」 를 보낸다.** 별도 파일은 필요 없다.
판정 기준과 틱 수는 `scripts/loop/steps/stalls.ts` 머리 주석의 「멈춤 확인」 이 소유한다.

- **횟수는 `pipeline.stall_error_retries` 다.** 기본 3이고 0 이면 끈다. `orch config set pipeline.stall_error_retries 5 --json` 으로 바꾼다.
- **상한에 이르렀거나 `error` 가 아닌 멈춤이면 코디네이터에게 `WORKER-STALLED` 로 알린다.** 보내기가 실패해도 알린다.
- **`orch worker pause` 로 일시 중지한 worker 에게는 보내지 않고 바로 `WORKER-STALLED` 로 알린다.**
- **횟수는 멈춤마다 센다.** 같은 상태가 이어지는 동안 `since` 가 그대로이고, 작업 중 화면을 거쳐 다시 멈추면 `since` 가 바뀐다. 기록은 `<orch 루트>/state/stall-retries.json` 에 dispatch 별로 둔다.
- **지시는 `orch worker send` 로 보낸다.** Orca 가 worker 를 깨운다.
- **다시 보낸 worker 의 화면이 그대로면 같은 화면이 기준 틱 수만큼 더 이어질 때 다시 보낸다.** 상한까지 같다.
- **사람이 Esc 로 끊은 화면(`interrupted`)은 멈춤으로 세지 않는다.** 사람이 일부러 멈춘 작업을 다시 돌리지 않는다.

**핸들러가 있으면 핸들러가 먼저 돌고 코어 기본은 돌지 않는다.** 다시 시도시킬지와 횟수, 보내는 말을 저장소가 달리 정할 때만 `.orch/hooks/worker-stalled.ts` 를 둔다.
옛 저장소가 예전 문서의 예시를 그대로 두었다면 코어와 같은 일이라 지워도 된다. `orch doctor` 가 `STALL-RETRY-HANDLER` 로 알린다.
핸들러가 코어와 다르게 하려면 아래 규칙을 따른다.

- **0 으로 끝나면 코디네이터를 깨우지 않는다.** 0 이 아니면 루프가 그 Run 에 `WORKER-STALLED` 메시지를 보내 코디네이터가 깨어난다.
- **넘길 때는 10 으로 끝낸다.** 루프 로그에 `HOOK-REJECT worker-stalled <이유>` 가 남는다. 다른 0 아닌 값도 넘기지만 `HOOK-FAIL worker-stalled <종료 코드>` 로 남아 핸들러의 결함과 구분되지 않는다. 
- **횟수는 멈춤마다 센다.** 같은 상태가 이어지는 동안 입력의 `since` 가 그대로이고, 작업 중 화면을 거쳐 다시 멈추면 `since` 가 바뀐다. dispatch 수명 전체로 세면 앞 멈춤에서 쓴 횟수 때문에 다음 멈춤을 다시 시도시키지 못한다.
- **0 으로 끝나면 같은 화면이 기준 틱 수만큼 더 이어질 때 다시 불린다.** 다시 시도한 worker 의 화면이 그대로일 수 있어서다. 화면에 오류 줄이 늘어도 다시 불린다. 0 이 아니면 그 화면에는 다시 불리지 않는다.
- **사람이 Esc 로 끊은 화면(`interrupted`)에는 불리지 않는다.** 사람이 일부러 멈춘 작업을 다시 돌리지 않는다.
- **지시는 `orch worker send` 로 보낸다.** Orca 가 worker 를 깨운다. `orch worker nudge` 를 쓰는 저장소 핸들러는 doctor 의 NUDGE-HANDLER 경고를 따라 바꾼다.
  <!-- orch-compat -->
  `ORCH_SCRIPTS`(스크립트 폴더)도 계속 넘기지만 스크립트는 그 아래 묶음 폴더(`worker/nudge-worker.ts` 꼴)로 옮겼다. `$ORCH_SCRIPTS/<이름>.ts`, `join(ORCH_SCRIPTS, '<이름>.ts')` 꼴은 파일이 없어 깨진다. 핸들러는 `node "$ORCH_BIN" <묶음> <동작>` 으로 부른다. doctor 가 `DIRECT-PATH` 로 알린다.
- 코어가 `error` 로 보는 오류 줄은 에이전트가 오류를 그리는 공통 형식뿐이다. 그 밖의 문구는 입력의 `lines` 로 핸들러가 판정한다. 그 판정을 쓰려면 `orch config set pipeline.stall_ticks.idle 2 --json` 으로 연속 확인할 틱 수를 정한다.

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
| `INVALID-CONFIG ... doctor migrate-hooks ... --apply` | `orch doctor` 가 지운 설정 칸을 찾았다 | worker와 머지 큐가 끝난 뒤 아래 절차로 핸들러로 옮긴다 |
| `INVALID-CONFIG <경로> <이유>` (그 밖) | `config.json` 의 그 경로에 문제가 있다. 문제 종류는 깨진 JSON(경로 `config.json`), 모르는 절·키·이름, 틀린 값, 짝 규칙 위반이다 | `orch config set` 으로 그 경로를 고치거나 `orch config unset` 으로 오타 키를 지운다. 깨진 JSON 은 파일을 복구한다([`overlay.md`](overlay.md) 의 「자동 머지 리뷰 조건」). 문제마다 한 줄이다 |
| `CLI-DEPS-MISSING <이유>` | 설정 검사표가 쓰는 의존(zod)을 불러오지 못했다. `orch doctor` 가 설정 검사만 건너뛰고 나머지는 돈다. 종료 코드에는 영향이 없다 | 플러그인을 다시 설치하거나(`claude plugin update fos-skills@fos-skills`) 플러그인 폴더에서 `npm ci --ignore-scripts` 를 돈다 |

거부할 수 있는 이벤트에서는 `HOOK-FAIL` 도 거부처럼 멈춘다. 모르는 실패로 머지하거나 지우지 않기 위해서다.
나머지 이벤트에서 명령의 종료 코드에 반영하는지는 `docs/flow.md` 「갈래」 표가 소유한다.
지난 실행은 `<orch 루트>/state/hooks.jsonl` 에 한 줄씩 남는다.

## 옛 설정 칸 옮기기

`INVALID-CONFIG ... migrate-hooks` 가 나오면 머지 큐와 worker 가 돌지 않을 때 `orch doctor migrate-hooks` 로 미리보기를 보고 `--apply` 로 옮긴다. 지운 칸마다 같은 일을 하는 핸들러를 만들고 그 칸을 설정에서 지운다.
만든 `.orch/hooks/<이벤트>.ts` 를 열어 옛 명령이 그대로 들었는지 본다. `추적 파일` 줄이 나왔으면 공개 저장소에 올리면 안 되는 값이 없는지 본 뒤 그 `git add -f` 명령으로 더해 커밋한다.
지운 칸의 목록은 `scripts/lib/config.ts` 의 `REMOVED_CONFIG_KEYS` 가, 판정과 종료 코드는 `scripts/doctor/migrate-hooks.ts` 머리 주석이 소유한다.

## 가드가 막는 호출

핸들러의 PATH 맨 앞에는 `scripts/lib/guard/` 의 `orca`, `gh` shim 이 있다. 코어 명령만 해야 하는 호출을 핸들러가 모르고 쓰는 실수를 막는다.

- `orca terminal send`. worker 에게 보내는 일은 `send-to-worker` 가 한다
- `gh pr merge`, `gh pr update-branch`, `gh pr ready`, PR 머지와 브랜치 갱신 API, GraphQL 의 머지 mutation. 머지는 머지 큐가, base 합치기는 차례가 온 PR 에만 코어가 한다

막히면 stderr 에 이유를 내고 종료 코드 126 으로 끝난다. 판정의 원본은 `scripts/lib/guard/guard.ts` 머리 주석이다.
worker 에게 보내는 코어 명령은 `orch worker send` 다. 터미널 직접 입력은 사용하지 않는다.
가드는 보안 경계가 아니다. 진짜 실행 파일 경로(`ORCH_REAL_ORCA`, `ORCH_REAL_GH`)가 환경에 보이므로 일부러 부르면 우회된다. 근거는 [ADR-013](../../../docs/adr/013-orch-worker-stalled.md) 이 소유한다.

## Claude 커밋 제목 검사

플러그인의 `hooks/hooks.json` 에 등록한 `block-broken-commit-subject.ts` 는 Claude 의 Bash 호출에서 커밋과 push 전에 제목 첫 줄을 검사한다. 글자 `\n\n`, `cat <<` 로 시작하는 코드와 `EOF` 만 있는 제목을 막는다. `python`·`python3`·`gh` 로 시작하면 제목에 한글이 없고 셸 문법 표지, Python 파일 경로, gh 하위 명령이 있는 경우만 막는다. `gh 인증 안내를 고친다` 같은 일반 제목은 허용한다. 낱개 `\n` 과 본문의 코드 예시는 통과한다.

`block-worker-done.ts` 는 worker 가 맡은 PR 이 열려 있는 동안 Claude 의 Bash 에서 `orca orchestration send --type worker_done` 을 막는다. 실패 보고(`--outcome failed`), 사람이 머지하도록 맡긴 작업, PR 없는 작업은 통과시킨다. dispatch, 지시서 또는 GitHub 조회에 실패해도 완료 보고가 멈추지 않도록 통과시킨다.

`git commit` 의 첫 `-m` 이나 `-F` 파일을 읽고, push 때는 어느 원격 추적 브랜치에도 없는 커밋만 읽는다. main 을 merge 나 rebase 하면서 들어온 과거 커밋도 이미 원격에 있으면 검사하지 않는다. 커밋을 조회하지 못하면 push 를 허용한다. 막혔으면 메시지를 파일로 써서 다시 커밋하고, 이미 만든 커밋은 amend 나 rebase 로 고친다.

`-m` 값 하나가 `"$(cat <<'EOF' ... EOF)"` 처럼 구분자를 따옴표로 감싼 cat heredoc 이면 본문을 메시지로 읽는다. 따옴표 없는 heredoc 구분자, 그 밖의 변수·명령 치환, stdin 으로 넘기는 메시지와 호출 중 생성하는 파일은 실행 전에 알 수 없어 commit 검사에서 건너뛴다. 큰따옴표 메시지에 변수나 역따옴표가 있어도 제목 첫 줄의 글자 `\n\n` 은 검사한다. push 검사는 실제 커밋을 확인한다. 이 훅은 Claude 플러그인에만 등록되며 Codex worker 에는 적용되지 않는다.

명시한 push 원본 ref 나 `src:dst` 의 src 를 검사한다. 원본을 생략하면 HEAD 를 검사한다. 삭제와 태그·브랜치 일괄 전송, 동적인 ref, 알 수 없는 옵션처럼 대상을 확정할 수 없으면 통과시킨다.

## worker 의 완료 보고 검사

Claude Code 와 Codex 에서 셸로 `worker_done` 을 보낼 때, 맡은 PR 이 열려 있으면 훅이 막고 준비 보고 방법을 안내한다. worker 나 PR 상태를 확인할 수 없으면 명령을 통과시킨다.

## worker 의 기다리는 중 턴 종료 검사

Codex worker 가 열린 PR 의 검사나 리뷰를 기다린다며 턴을 끝내려 하면 Stop 훅(`block-idle-stop.ts`)이 한 번 되돌리고 `orch queue gate <PR> --wait` 전경 실행을 안내한다. 끝내면 Orca 가 「Worker stopped without reporting」 을 코디네이터에게 바로 보내기 때문이다.
대화 기록 끝에서 마지막 일(push, gate, CI 로그, 리뷰 회신)이 마지막 질문(ask)과 준비됨 보고보다 뒤일 때만 되돌린다. 질문이나 준비됨 뒤의 대기, 머지를 사람에게 맡긴 지시서, PR 없는 일은 통과한다.
두 번째 종료(`stop_hook_active`)와 상태를 확인하지 못한 경우도 통과시켜 worker 가 영영 못 끝내는 일이 없게 한다. Claude worker 는 하위 에이전트를 기다리며 턴을 끝내는 것이 정상이라 이 훅을 등록하지 않는다.

Codex 매니페스트에는 완료 보고 검사와 이 Stop 검사만 등록한다. 상주 루프는 Codex 플러그인 캐시에서 변경을 감지한 홈의 훅 신뢰를 다음 틱에서 다시 확인한다. 실패하면 루프 로그에 남긴다. 직접 확인할 때는 `orch doctor trust-hooks`를 쓴다. 배경과 실측 결과는 [ADR-007](../../../docs/adr/007-codex-manifest-without-hooks.md)에 있다.

## 직접 머지 검사

`hooks/block-direct-merge.ts` 는 Claude 의 Bash 에서 orch 저장소의 PR 을 `gh pr merge` 로 머지하는 호출을 거부하고 `orch queue merge` 를 안내한다. 직접 머지하면 CI 와 리뷰 검사, 머지 뒤 마무리를 건너뛰기 때문이다.
`.orch` 가 없는 저장소와 다른 저장소의 PR 은 통과한다. 판정과 막지 못하는 호출은 그 파일 머리 주석이 소유한다. Codex 세션에는 적용되지 않는다.

## 워크트리 자리

플러그인 훅은 Orca 를 쓰지 않는 저장소에서도 켜진다. 주 checkout 에 `.orch` 디렉터리가 있거나, `ORCH_DIR` 이 그 저장소 안을 가리킬 때만 Orca 자리로 동작한다. 저장소 밖의 `ORCH_DIR` 은 그 저장소를 orch 저장소로 보지 않는다.

`hooks/block-worktree-path.ts` 는 Bash, exec_command, shell_command 의 `git worktree add` 와 `move` 가 `worktrees/<저장소 이름>/<이름>` 밖이면 거부한다. `git worktree remove` 와 list 는 보지 않는다. 판정, 변수 풀기, 따옴표 처리는 그 파일 머리 주석이 소유한다. `block-git-after-cd.ts` 가 막는 git 쓰기(merge, commit, push, reset, rebase)와 명령이 겹치지 않는다.

`hooks/worktree-create.ts` 는 Claude 의 WorktreeCreate 에서 그 저장소의 워크트리를 Orca 자리에 만든다. 먼저 `orca worktree create` 를 부르고, 없거나 실패하면 `git worktree add` 로 만든다. `.orch` 가 없으면 `.claude/worktrees/<이름>` 을 훅이 직접 만들고 그 절대 경로를 stdout 에 한 줄로 낸다. 등록된 WorktreeCreate 는 Claude 의 기본 git 만들기를 대신하므로, 경로를 비우고 빠져나가는 방법은 없다. 이 훅이 있으면 Claude 는 `.worktreeinclude` 를 적용하지 않는다.

Codex 매니페스트에는 이 두 훅을 넣지 않는다. Codex 에는 완료 보고 검사와 기다리는 중 턴 종료 검사만 등록한다. 배경은 [ADR-007](../../../docs/adr/007-codex-manifest-without-hooks.md) 에 있다.
