// 상주 루프의 시작과 멈춤, 한 저장소에 하나만 돌게 하는 잠금, 틱 자식을 띄우고 결과를 loop.json 에 합치는 부모(--foreground)다.
// 사용법과 종료 코드는 orch-loop.ts 머리 주석이, 틱 자식이 하는 일은 steps/ 의 단계 파일이 소유한다.
// 틱 사이에 할 일의 차례(저장, 느린 틱, 넘기기, 상태 옮기기)는 core/loop-next-step.ts 가 정하고, 여기서는 그 답대로 실행한다.
// 틱 자식이 끝날 때마다(--once 가 아니면) 플러그인 자동 갱신(plugin-auto-update.ts), 하루 한 번의 모델 감지(model-watch.ts), 하루 한 번의 배정 스냅샷(lib/usage/routing-policy.ts)을 부른다. 실패는 loop.log 에만 남는다.
//
// 한 저장소에 하나: --foreground 는 시작할 때 state/loop.lock 을 wx 로 만들어 자기 pid 를 적고, 끝날 때 자기 pid 가 든 잠금만 지운다.
//     죽은 pid 의 잠금은 lib/coordinator/events.ts 의 reclaim 으로 회수한다. pid 가 살아 있어도 루프 프로세스(lib/coordinator/loop.ts 의 isLoopProcess)가
//     아니면 죽은 잠금으로 보고 회수한다. 죽은 루프의 pid 를 다른 프로세스가 다시 받았을 수 있다.
//     pid 가 살아 있는데 ps 로 판정할 수 없으면(isLoopProcess 가 null) 루프가 쥔 것으로 보고 회수하지 않는다. 잘못 회수하면 루프가 둘이 된다.
//     그 pid 를 다른 저장소의 루프나 잠금보다 늦게 시작한 프로세스가 받았으면 그것도 죽은 잠금이다.
//     잠금 셋(loop.lock, loop-runs.lock, takeover.lock)의 내용은 pid 한 줄로 둔다. 옛 버전은 숫자 한 줄이 아닌 잠금을 깨진 것으로 보고 빼앗으므로,
//     시작 시각을 안에 적으면 두 버전이 함께 도는 동안 루프가 둘이 된다. 쥔 쪽은 잠금을 만들기 전에 시작했으므로 파일의 수정 시각과 비교한다.
//     옛 버전이 만든 잠금도 같은 방법으로 읽는다.
//     살아 있는 루프가 쥐고 있으면 LOOP-RUNNING 과 4 다.
//     루프는 틱마다 시작하기 전에 잠금이 아직 자기 것인지 다시 본다. 다른 루프가 쥐었으면 틱을 돌지 않고 같은 줄과 4 로 끝나고, 없어졌으면 다시 만든다.
//     넘겨받기 모드의 새 루프는 옛 pid 가 자기 pid 로 바뀔 때까지 기다리고 자기 pid 면 잠금을 얻는다(docs/features/orch/loop-self-update/design.md 의 DECISION1).
//     --start 는 loopStatus 와 이 잠금을 함께 본다.
//
// 등록 잠금: state/loop-runs.lock 은 마지막 Run 을 빼고 TERM 을 보내는 사이에 다른 세션의 --start 가 꺼질 루프에 합류하는 틈을 막는다.
//     쥐는 구간은 셋이다. --stop --run 의 등록 해제부터 루프가 끝날 때까지, 새로 띄우는 --start 의 도는 루프 확인부터 자식 spawn 까지,
//     합류하는 --start 의 pid 재확인과 등록 쓰기다. orca 조회는 잠금 밖에서 하고, 잡는 차례는 늘 takeover.lock 다음이다.
//     재진입하지 않는다. 쥔 채 잠금을 잡는 함수를 부르면 자기 pid 를 남의 것으로 보고 한도까지 기다린다.
//     한도(ORCH_LOOP_RUNS_LOCK_WAIT_SEC, 기본 30초) 안에 얻지 못하면 --start 는 LOOP-RUNS-BUSY, --stop 은 LOOP-STOP-BUSY 와 1 이다.
//
// 명의: Orca 는 orchestration 호출의 호출자를 그 프로세스가 나온 터미널로 정한다. 환경 변수를 빼도 바뀌지 않는다(실측).
//     루프는 --start 한 터미널의 명의를 물려받으므로, 그 터미널이 다른 Run 에 묶였으면 이 Run 의 질문 조회가 consumer_fenced
//     ("This caller is bound to Run X, not Run Y")로 틱마다 실패한다. 그래서 --start 는 띄우거나 합류하기 전에
//     `orca orchestration check --run <Run> --peek --types question` 을 한 번 불러 본다. 묶인 Run 은 오류 문구에서 읽고,
//     없으면 run-current 로 읽고, 그것도 못 읽으면 unknown 이다. consumer_fenced 가 아닌 실패는 명의 문제로 보지 않고 stderr 에 적고 진행한다.
//     --foreground 는 시작할 때 자기가 묶인 Run 을 loop.json 의 bound_run 에 적는다. --start 가 띄운 자식은 부모가 띄우기 전에 run-current 로
//     읽어 ORCH_LOOP_BOUND 로 넘긴 값을 쓰고 다시 조회하지 않는다. 조회가 느려도 시작 대기 한도 안에 loop.json 을 쓰게 하려는 것이다.
//     직접 띄운 --foreground 는 run-current 로 읽는다. 묶이지 않았으면 null 이고,
//     읽지 못하면 적지 않는다. 묶이지 않은 루프는 여러 Run 을 조회할 수 있어 합류를 받는다.
//     루프를 띄운 터미널은 terminal_handle 에 적는다. 그 Run 에 묶인 다른 터미널이 --start 하면 이 값을 대조해 바뀐 명의로 다시 띄운다.
//
// Run(Run 규칙은 docs/features/orch/orch-main-coordinator/design.md): 루프는 lib/coordinator/loop.ts 의 「Run 등록」 이 정한 Run 들을 맡는다. 앞이 주 Run 이다.
//     부모는 틱마다 등록을 읽어 loop.json 의 runs(목록)와 run(주 Run)에 적는다. 등록된 Run 이 있던 루프는 마지막 Run 이 빠지면
//     다음 틱 전에 LOOP-EMPTY 줄을 내고 0 으로 끝난다. 처음부터 등록이 없던 루프(Run 없이 띄웠다)는 --stop 까지 돈다.
//     --foreground 는 시작할 때 다른 Run 의 등록 가운데 registered_at 이 앞 loop.json 의 alive_at(앞 루프가 마지막으로 살아 있던 때)
//     이전인 것을 지우고 --run(또는 finish.run)을 등록한다. 루프가 죽은 뒤 끝난 세션의 Run 을 계속 맡지 않게 하려는 것이다.
//     그 뒤의 등록은 남긴다. 살아 있는 루프 없이 --start 한 세션은 등록의 registered_at 을 새로 쓰므로, 루프가 죽어 여러 세션이 함께
//     --start 해도 서로의 등록을 지우지 않는다. 앞 loop.json 이 없으면(alive_at 을 읽지 못하면) 지우지 않는다.
//     이미 등록된 Run 은 명의 확인과 메인 판정보다 먼저 새로 쓴다. 둘 다 orca 조회라 느릴 수 있고, 그사이 함께 --start 한 다른 세션의
//     루프가 떠서 이 Run 의 옛 등록을 지우면 메인 판정이 이 Run 을 새 Run 으로 보고 MAIN-EXISTS 로 막는다(CI 에서 실제로 났다).
//     이때는 시각만 바꾸고 등록의 coordinator_terminal 은 그대로 둔다. 명의 확인에서 막히면(5) 시각도 되돌린다.
//     거절된 터미널이 그 Run 의 터미널로 남으면 메인 판정이 끝난 Run 을 살아 있는 메인으로 보고 다른 Run 의 시작을 막는다.
//     그렇게 새로 쓴 Run 이 도는 루프를 만나면 합류로 보고 LOOP-JOINED 와 0 이다.
//     지운 Run 의 세션이 살아 있으면 LOOP-RESTARTED 메시지나 doctor 의 미등록 안내를 따라 다시 등록한다.
//     --stop 도 --run 이 없으면 finish.run 을 쓴다.
//     Run 하나를 빼는 종료는 stopRun 이 줄을 찍지 않고 RunStopResult 로 돌려준다. stop() 은 그 값을 --stop 의 줄과 종료 코드로 바꾼다.
//
// 빠른 틱과 전체 틱은 조회 뒤 tick_sec마다 별도 자식이 대기 한 건을 시작할 수 있다. 단발 실행은 끝 확인만 한다.
// 틱 자식: 부모는 틱 자식 하나가 끝나면 pipeline.tick_sec 을 기다린 뒤 다음 틱 자식을 띄운다. 겹치지 않는다.
//     pipeline.slow_sec 이 있고 --once 가 아니면 틱 자식을 --fast 로 띄우고, 느린 틱 자식(--slow, orch-loop.ts 머리 주석의 「느린 단계」)을
//     따로 띄운다. 느린 틱은 앞 느린 틱이 끝났고 그 시작에서 slow_sec 이 지난 뒤, 빠른 틱을 띄우기 직전에 띄우고 기다리지 않는다.
//     남은 GitHub 한도가 낮으면 slow_sec 에 lib/github/gh-rate-limit.ts 의 budgetSlowdown 배수(2, 4)를 곱한 만큼 지난 뒤에 띄운다.
//     느린 틱끼리는 겹치지 않는다. 끝나면 결과 줄의 errors 만 합쳐 loop.json 에 쓰고, 0 이 아니거나 결과 줄이 없으면 errors 의 slow-tick 에
//     이유를 두고 바뀐 이유일 때만 WATCH-ERROR slow-tick 을 보낸다. 루프가 끝나거나 넘겨줄 때는 도는 느린 틱이 끝나기를 기다린다.
//     느린 틱은 lib/coordinator/loop.ts 의 slowTickLimitMs(3 × slow_sec, 적어도 30분. ORCH_SLOW_TICK_LIMIT_SEC 로 바꾼다)를 넘기면 그룹째 끊는다. 걸린 정리 명령 때문에
//     정리와 보드 동기화가 알림 없이 영영 돌지 않거나, 넘겨주기가 그 끝을 끝없이 기다리지 않게 한다. 끊긴 것도 위와 같이 WATCH-ERROR slow-tick 이다.
//     틱을 자식 프로세스로 떼어 낸 것은 lib 의 조회(질문 조회, gh)가 동기라, 같은 프로세스에서 돌면 그동안 생존 타이머가 돌지 못해서다.
//     틱 자식은 자기 프로세스 그룹으로 띄운다(lib/proc.ts runAsync 의 group). 부모가 신호를 받으면 그 그룹 전체에 TERM 을 보내고,
//     TICK_STOP_GRACE_MS 뒤에도 그룹이 남아 있으면 KILL 을 보낸다. 이 유예는 틱 자식이 자기 자식을 끝내는 유예(lib/proc.ts 의
//     STOP_GRACE_MS)보다 길다. 같으면 틱 자식이 손자(정리 명령 같은 것)에 KILL 을 보내기 전에 부모의 KILL 이 틱 자식에 닿아 손자가 남는다.
//     부모가 KILL 로 죽으면 신호를 전하지 못한다. 그래서 틱 자식은 PARENT_POLL_MS(2초)마다 부모가 ORCH_LOOP_PARENT 로 넘긴 pid 를 보고, process.ppid 가
//     그 pid 와 다르거나 그 pid 가 죽었으면 SIGHUP 을 받은 것처럼 자기 자식을 끝내고 129 로 끝난다. 동기 조회(질문 조회, gh) 중에는 타이머가
//     돌지 못하므로 단계를 시작하기 전마다 이벤트 루프에 한 번 양보하고 같은 것을 본다(ParentGuard 의 pause). 사라졌으면 다음 단계를 시작하지 않는다.
//     빠른 틱과 전체 틱마다 별도 자식이 이전 담당과 잔류 실행을 확인한다. 종료가 불명확하면 복구와 알림만 한다.
//     시작 명령은 이 부모가 틱 전용 연결에서 한 번만 보낸다. 단발도 틱이 결과를 저장할 때까지 기다린다.
//     앞 루프가 남긴 틱: 새로 뜬 루프(넘겨받기가 아닌 시작)는 첫 틱 전에 프로세스 목록을 한 번 읽어 이 저장소의 틱 자식을 찾고, 끝날 때까지 기다린다.
//     두 틱이 겹치면 같은 조회와 알림이 두 번 나간다. 기다리는 한도는 ORCH_LOOP_OLD_TICK_WAIT_SEC(양수 초, 기본 60)이고, 넘기면 LOOP-OLD-TICK 줄을 남기고
//     첫 틱을 돈다. 기다리는 동안에도 생존 타이머가 돈다. 넘겨줄 때는 옛 루프가 자기 틱을 모두 끝낸 뒤라 보지 않는다.
//     부모가 없으면 stdout 을 읽는 쪽도 없으므로 그 뒤의 쓰기 오류(EPIPE)는 버린다.
//     틱 자식은 loop.json 을 읽기만 한다(이전 errors, ci, stalls 를 보려고). 부모가 결과 줄을 합쳐 last_tick(결과의 tick_at), ticks, errors,
//     ci 와 stalls(결과에 있을 때만 통째로 바꾼다)를 쓴다.
//     결과 줄 앞의 출력과 stderr 는 부모가 로그로 옮긴다. 결과 줄을 읽었으면 종료 코드와 상관없이 합친다. 버리면 그 틱이 이미 알린
//     CI 상태가 loop.json 에 남지 않아 다음 틱이 같은 실패를 다시 알린다. 틱 자식이 0 이 아니면 errors.tick 에 `종료 코드 <n>` 을 둔다.
//     결과 줄 없이 끝나면 last_tick 은 그대로 두고 errors.tick 에 `종료 코드 <n>`(0 이 아닐 때)이나 `결과 줄 없음` 을 둔다.
//
//     실패 이유에는 출력의 원인 줄을 더하고, 숫자 묶음을 제외한 같은 원인이 연속 세 번째 틱이면 바로 한 번 알린다.
//
// 메인(계약은 docs/features/orch/orch-main-coordinator/design.md 의 「메인 판정」): --start 는 명의 확인 뒤, --run 이 아직 등록되지 않았으면 lib/coordinator/main-coordinator.ts 의 findMain 으로 메인을 판정한다.
// --start 가 0, 4, 6 으로 끝나면 지금 터미널의 main-open.json 기록을 지운다. 잠금을 얻지 못해도 종료 코드는 유지한다.
//     메인이 다른 Run 이면 등록하지 않고 MAIN-EXISTS 와 6, --take-over 만 있으면 TAKEOVER-CONFIRM 과 6 이다.
//     메인이 없거나(등록이 있었는데 살아 있는 Run 이 없다) --take-over --confirmed 면 takeover.ts 가 넘겨받는다. 판정하지 못하면 MAIN-UNKNOWN 과 1.
//     이미 등록된 Run 과 등록이 없던 루프는 지금 흐름이다.
//     Run 이 다른 저장소의 살아 있는 루프에 등록됐거나 부른 터미널이 Run 의 코디네이터와 다르면 시작 전에 멈추고,
//     각각 LOOP-START-OTHER-REPO 와 상태 확인·새 Run 명령 또는 LOOP-START-OTHER-COORDINATOR 와 run-use 명령을 내고 5 로 끝난다.
//     그 전에 --run 이 있든 없든, 루프가 맡은 Run 이 있고 메인이 없는데 부른 터미널이 어떤 Run 에도 묶이지 않았으면(run-current 가 비었다)
//     LOOP-START-UNBOUND <--run 또는 주 Run> 과 LOOP-REBIND 복구 명령, 5 다. 묶이지 않은 터미널은 어떤 Run 의 코디네이터도 아니라
//     루프에 합류해도 메인이 계속 빈다. 진입점은 run-current 가 비면 --run 을 finish.run(옛 Run 일 수 있다)으로 채운다.
//
// 스스로 다시 뜨기: 틱 출력 전에 설치본을 보고 처음 바뀌었을 때 LOOP-STALE 을 쓴다.
//     그 뒤 빠른 틱과 느린 틱의 STALE-BUNDLE 줄은 옮기지 않고, 이 저장소의 마무리·머지 큐를 최대 60분 기다린다. 설정 오류는 기다리지 않는다.
//     생존 타이머를 멈추고 새 루프를 넘겨받기 모드로 띄운 뒤 잠금을 넘긴다. 새 loop.json 확인 뒤 옛 루프가 끝난다.
//     기다리는 사이 신호를 받았으면 띄우지 않고 그 신호의 종료 코드로 끝난다. 마지막 Run 이 빠졌으면 띄우지 않고 다음 틱 전에 LOOP-EMPTY 로 끝난다.
//     넘겨받는 루프는 Run 등록을 지우거나 다시 만들지 않는다. 실패하면 잠금을 되찾고 옛 루프가 계속 돈다.
//     등록된 Run 마다 LOOP-UPDATED 는 DIGEST 로 모으고 LOOP-UPDATE-FAIL 은 바로 한 번 보낸다. 전송 실패는 로그에만 남긴다.
//
// 생존 타이머: 부모가 틱과 따로 ORCH_LOOP_ALIVE_SEC(양수 초, 기본 30)마다 loop.json 의 alive_at 을 쓴다. 시작할 때도 한 번 쓴다.
//     그래서 긴 틱(정리의 대기, 끝난 dispatch 이어 쓰기)도 죽은 것으로 보이지 않는다.
//
// 대상 폴더: --repo 폴더가 사라지면 LOOP-REPO-GONE <repo> 를 내고, 진행 중인 틱 자식을 끝낸 뒤 143(SIGTERM)으로 끝난다.
//     상태 폴더를 다시 만들지 않는다. 생존 타이머, 다음 틱을 띄우기 전, 틱이 돌아온 직후에 본다.
//     틱 자식은 틱을 시작할 때 폴더가 없으면 같은 줄을 내고 단계를 돌지 않는다. 도는 중인 틱은 부모가 끝낸다.
//
// loop.json: 부모만 쓴다. 칸은 core/loop.schema.ts 가 정한다.
//     시작할 때 앞 loop.json 의 errors, ci, stalls 를 이어받는다. 다시 띄운 루프가 같은 실패를 다시 알리지 않게 한다.
//     틱 결과를 쓰지 못하면(디스크가 가득 찬 경우) LOOP-UNSAVED 를 남기고 등록된 Run 마다 한 번 알린 뒤, 다시 쓸 때까지 메모리에 든 채 다음 틱과 넘겨주기를 미룬다. 틱은 앞 틱이 이미
//     알렸다는 표시(errors 의 `told:<출처>`)를 이 파일에서만 읽어, 쓰지 못한 채 띄우면 같은 글을 다시 보낸다. 그동안 alive_at 도 멈춰 doctor 가 응답 없음으로 알린다.
//     다시 쓰기는 생존 타이머가 한다. --once 는 다음 틱이 없어 실패로 끝난다.

import { AsyncLocalStorage } from "node:async_hooks"
import { refreshWatcher } from "./refresh.ts"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { retentionTimer } from "../lib/board/retention.ts"
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises"
import { isObject } from "../core/json.ts"
import { bundleVersion, currentBundle, ownBundle } from "../lib/bundle.ts"
import { livePathOr } from "../lib/folder-paths.ts"
import { markSession } from "../lib/machine/session-version.ts"
import { envMs } from "../lib/env.ts"
import { notifyAddress } from "../lib/distribution/address-notice.ts"
import { issueClosed } from "../lib/distribution/distribute.ts"
import { reclaim } from "../lib/coordinator/events.ts"
import { createLock, freshEmpty, lockHolder, lockPid, loopOf, readText, releaseLock, tryLoopLock } from "../lib/coordinator/loop-lock.ts"
import {
  DEFAULT_ALIVE_SEC,
  slowTickLimitMs,
  isStateLoop,
  isRegistered,
  lockFile,
  loopStatus,
  readLoop,
  readRunEntries,
  registeredRuns,
  registerRun,
  runsLockFile,
  tickPids,
  unregisterRun,
  writeLoop,
} from "../lib/coordinator/loop.ts"
import { ciEntries, errorEntries, restartEntries, stallEntries, type LoopState } from "../core/loop.schema.ts"
import { afterTickStep, causeKey, failureStep, runsStep, slowTickStep, type UpdateAnswer } from "../core/loop-next-step.ts"
import { namesIn } from "../lib/fs.ts"
import { markStreakSent, watchStreak } from "../lib/coordinator/notice-digest.ts"
import { orcaJson } from "../lib/orca.ts"
import { ghBudgetSlowdown } from "../lib/github/gh.ts"
import { slowdownLine } from "../lib/github/gh-rate-limit.ts"
import { short } from "../lib/output.ts"
import { makeParent } from "../lib/paths.ts"
import { stateFile, type StateFile } from "../lib/state-layout.ts"
import { moveFolderTick } from "./folder-move-tick.ts"
import { moveStateTick } from "./state-move-tick.ts"
import { refreshInChild } from "../lib/config-reference-stamp.ts"
import { NO_LIMIT_MS, runAsync, scriptCommand, signalCode, STOP_GRACE_MS, stopChildren, stopping } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { alive, signal } from "../lib/process.ts"
import { holderAlive, modifiedAt } from "../lib/owner-lock.ts"
import { processes } from "../lib/queue/queue-process.ts"
import { randomUUID } from "node:crypto"
import { overlapChecks } from "./launch-overlap.ts"
import { executeStart } from "../lib/launch/start-channel.ts"
import { launchCodex } from "../lib/cloud/codex-run.ts"
import type { Previous } from "./launch-owner.ts"
import { sendNotice } from "../lib/coordinator/run-notice.ts"
import { waiterPids } from "../lib/coordinator/waiters.ts"
import { orchWord } from "../lib/commands.ts"
import { findMain, otherLoopRepo } from "../lib/coordinator/main-coordinator.ts"
import { clearOpenedMain } from "../lib/coordinator/open-main.ts"
import { callerRun, readRebindRun, RUN_LOOKUP_NOTICE, runRebindCommand, runRebindTarget } from "../lib/coordinator/main-guard.ts"
import type { Caller } from "../lib/coordinator/main-guard.ts"
import { shQuote } from "../lib/py.ts"
import { createSteps, ownerNotice } from "../lib/coordinator/run-guidance.ts"
import { announce, coordinatorActivity, moveWorkers, notifyMoved, pendingRuns, settlePending, writePending } from "./takeover.ts"
import { busyReason, decide, HANDOVER_ENV, handOver, heirEntry, newSelfUpdate, observe, pendingHeir, releaseHandoverStderr } from "./self-update.ts"
import { watchModels } from "./model-watch.ts"
import { refreshRoutingPolicy } from "../lib/usage/routing-policy.ts"
import { forgetFailureNotice, readUpdateReport, updatePlugins, updateStateDir, updateSummary, type UpdateReport } from "./plugin-auto-update.ts"
import { watchPluginHookTrust } from "./plugin-hook-trust.ts"
import { readKeys } from "../core/config-zone.ts"
import { loadConfig } from "../lib/config.ts"
import type { Context, TickResult } from "./steps/context.ts"
import { dropStaleErrors } from "./steps/errors.ts"
import { iso, lines, log as writeLog, oneLine, setLogFile } from "./steps/shared.ts"
import { LOOP_NEXT } from "../lib/help/loop.ts"
import { next } from "../lib/help/tools.ts"
import { worktreeSshAgentLines } from "../lib/launch/ssh-agent.ts"

// 짧은 출력의 판정 줄에는 할 일을 붙인다(lib/help/loop.ts). 긴 출력과 loop.log 의 줄은 그대로다
const log = (line: string): void => writeLog(short() ? next(line, LOOP_NEXT) : line)

function startWaitMs(): number {
  return envMs("ORCH_LOOP_START_WAIT_SEC", 30)
}

const STOP_WAIT_MS = 20_000

const POLL_MS = 100

// --start 의 명의 확인 조회 한도
const PROBE_MS = 30_000

// notify 가 false 를 돌려주면 어느 Run 에도 알리지 못한 것이다. 알린 표시를 지워 다음 확인이 다시 알린다
export async function checkPluginUpdates(repo: string, notify: (report: UpdateReport) => unknown, update = updatePlugins): Promise<void> {
  const { auto_update } = readKeys(loadConfig(repo), "plugin", ["auto_update"])
  if (!auto_update) return
  const report = await update()
  if (report?.notifyFailure && notify(report) === false) forgetFailureNotice(report)
}

export function pluginUpdateNoticeSuffix(report: UpdateReport | null, targetVersion: string | null): string {
  return report?.version === targetVersion && report.results.length ? "\n" + updateSummary(report) : ""
}

// 부모가 틱 자식 그룹에 TERM 을 보낸 뒤 KILL 까지 기다리는 시간. 틱 자식의 STOP_GRACE_MS 보다 길다(머리 주석의 「틱 자식」)
export const TICK_STOP_GRACE_MS = STOP_GRACE_MS + 3_000

// 틱 자식이 부모가 살아 있는지 보는 간격(머리 주석의 「틱 자식」)
const PARENT_POLL_MS = 2_000

export class Usage extends Error {}

export function aliveSec(): number {
  const raw = process.env.ORCH_LOOP_ALIVE_SEC
  if (raw === undefined || raw === "") return DEFAULT_ALIVE_SEC
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Usage(`ORCH_LOOP_ALIVE_SEC 는 양수 초여야 한다: ${raw}`)
  return value
}

function passArgs(ctx: Context): string[] {
  return ["--repo", ctx.repo, ...(ctx.run ? ["--run", ctx.run] : []), ...(ctx.specsDir ? ["--specs-dir", livePathOr(ctx.specsDir)] : [])]
}

// 잠금을 얻으면 null, 살아 있는 다른 루프가 쥐고 있으면 그 pid 다.
// self 는 잠금에 적을 pid 다. 테스트의 가짜 자식(withLoopSpawner)만 이 프로세스가 아닌 pid 를 준다
async function takeLock(lock: StateFile, repo: string, from: number | null = null, self = process.pid): Promise<number | null> {
  lock.write((path) => makeParent(path, repo))
  const deadline = Date.now() + startWaitMs()
  while (Date.now() < deadline) {
    const got = lock.write((path) => tryLoopLock(path, loopOf(repo), self, from))
    if (typeof got === "object") return got.holder
    if (got === "wait") await sleep(POLL_MS)
  }
  throw new Error(`${lock} 를 ${startWaitMs() / 1000}초 안에 얻지 못했다`)
}

function runOf(state: LoopState | null, pid: number): string {
  return state && Number(state.pid) === pid && state.run ? state.run : "-"
}

function running(repo: string): { pid: number; run: string } | null {
  const status = loopStatus(repo, Date.now())
  if (status.alive) return { pid: Number(status.state.pid), run: status.state.run || "-" }
  const holder = lockHolder(lockFile(repo), loopOf(repo))
  return holder === null ? null : { pid: holder, run: runOf(readLoop(repo), holder) }
}

// 살아 있는 루프에 이 Run 을 더한다. 이미 맡고 있거나 Run 이 없으면 전처럼 LOOP-RUNNING 이다(orch-loop.ts 머리 주석의 --start).
// raced 는 띄운 자식이 다른 --start 의 루프에 잠금을 져 4 로 끝난 경우다. 이 Run 은 띄우기 전에 등록했으므로 합류로 본다.
// rejoin 은 살아 있는 루프가 없을 때 이 --start 가 이미 있던 등록을 새로 쓴 경우다(머리 주석의 「Run」). 그사이 뜬 루프에 합류로 본다.
// loop.json 의 pid 가 찾은 pid 와 다르면 루프가 막 뜨는 중이다. 그 루프는 시작할 때 앞 루프의 alive_at 이전 등록을 지우므로,
// 이미 등록된 Run 이어도 registered_at 을 새로 써서 지워지지 않게 한다(머리 주석의 「Run」)
// 등록은 등록 잠금 안에서 루프 pid 를 다시 본 뒤 쓴다. 그사이 루프가 끝났으면 등록하지 않고 LOOP_GONE 을 돌려준다(머리 주석의 「등록 잠금」)
async function joinLoop(ctx: Context, found: { pid: number; run: string }, raced: boolean, rejoin = false): Promise<number | typeof LOOP_GONE> {
  const state = readLoop(ctx.repo)
  const starting = state === null || Number(state.pid) !== found.pid
  const registered = ctx.run ? isRegistered(ctx.repo, ctx.run) : false
  if (ctx.run && (raced || rejoin || !registered)) {
    // 루프는 띄운 터미널의 명의로 조회한다. 묶인 Run 이 다르거나 모르면 이 Run 의 질문을 읽지 못하니 합류하지 않는다(머리 주석의 「명의」)
    const bound = await loopBound(ctx.repo, found.pid)
    if (bound !== null && bound !== ctx.run) {
      if (raced) unregisterRun(ctx.repo, ctx.run)
      log(`LOOP-START-FENCED ${ctx.run} ${bound} loop`)
      log(
        `안내: 도는 루프(pid ${found.pid})는 ${bound === UNKNOWN_BOUND ? "명의를 알 수 없어(loop.json 에 bound_run 이 없다)" : `Run ${bound} 에 묶여`} ` +
          `Run ${ctx.run} 의 질문을 읽지 못한다. 그 루프가 맡은 Run 이 모두 빠진 뒤 Run ${ctx.run} 의 코디네이터 세션에서 --start 한다`,
      )
      return 5
    }
  }
  if (ctx.run) {
    const run = ctx.run
    const held = await holdRuns(ctx.repo, async () => {
      if (running(ctx.repo)?.pid !== found.pid) return false
      registerRun(ctx.repo, run, ctx.specsDir, starting, process.env.ORCA_TERMINAL_HANDLE)
      return true
    })
    if (held === null) return runsBusy(ctx.repo)
    if (!held.value) return LOOP_GONE
    if (raced || rejoin || !registered) {
      log(`LOOP-JOINED ${found.pid} run=${ctx.run}`)
      return 0
    }
  }
  const shown = ctx.run && isRegistered(ctx.repo, ctx.run) ? ctx.run : found.run
  log(`LOOP-RUNNING ${found.pid} run=${shown}`)
  if (shown === "-") noRunWarning(ctx.repo)
  return 4
}

// 합류하려던 루프가 등록 직전에 끝났다. launch 가 받으면 처음부터 한 번 더 돈다
const LOOP_GONE = "loop-gone"

function runsBusy(repo: string): number {
  log(`LOOP-RUNS-BUSY ${runsLockFile(repo)}`)
  return 1
}

// Run 없이 뜬 루프는 성공처럼 보이지만 요청과 질문의 답을 받을 곳이 없다. 짧은 출력에도 남게 판정 줄로 다음 명령을 낸다(lib/coordinator/run-guidance.ts)
function noRunWarning(repo: string): void {
  log(`LOOP-NO-RUN 이 루프에는 Run 이 없어 요청과 질문의 답을 받지 못한다. 받으려면: ${createSteps(repo)}`)
}

// 머리 주석의 「명의」. Orca 는 이 프로세스가 나온 터미널로 호출자를 정한다
const FENCED = "consumer_fenced"

const UNKNOWN_BOUND = "unknown"
const UNBOUND = "unbound"

// --start 가 자식 루프에 넘기는 명의. {"run": <Run id 또는 null>} 이고, 읽지 못했으면 {} 다
const BOUND_ENV = "ORCH_LOOP_BOUND"

// 이 프로세스가 묶인 Run. 묶이지 않았으면 null, 읽지 못하면 undefined 다
function boundRun(): string | null | undefined {
  const got = orcaJson<{ run?: { id?: unknown } | null } | null>(["orchestration", "run-current"], { timeoutMs: PROBE_MS })
  if (!got.ok) return undefined
  const id = got.data?.run?.id
  return typeof id === "string" && id ? id : null
}

// --start 가 넘긴 명의. 넘기지 않았으면(--foreground 를 직접 띄웠다) 여기서 읽는다. 결과의 뜻은 boundRun 과 같다
function inheritedBound(env: NodeJS.ProcessEnv = process.env): string | null | undefined {
  const raw = env[BOUND_ENV]
  if (raw === undefined) return boundRun()
  try {
    const parsed = JSON.parse(raw) as { run?: unknown }
    if (!("run" in parsed)) return undefined
    return typeof parsed.run === "string" && parsed.run ? parsed.run : null
  } catch {
    return undefined
  }
}

// 이 프로세스가 run 을 조회하지 못하면(consumer_fenced) 묶인 Run 을, 조회하면 null 을 낸다.
// 다른 이유로 실패하면 명의 문제로 보지 않고 null 이다. 그 실패는 루프의 질문 확인이 WATCH-ERROR 로 알린다.
// 터미널에 묶인 Run 이 없는 오류(run-current 가 비거나 오류가 대상 Run 을 가리킨다)는 UNBOUND 다
function callerFenced(run: string): string | null {
  const got = orcaJson<unknown>(["orchestration", "check", "--run", run, "--peek", "--types", "question"], { timeoutMs: PROBE_MS })
  if (got.ok) return null
  if (!got.error.includes(FENCED)) {
    process.stderr.write(`orch-loop: Run ${run} 조회 확인이 실패해 명의를 판정하지 못하고 진행한다: ${got.error}\n`)
    return null
  }
  const named = /bound to Run ([^\s,.'"\\]+)/.exec(got.error)?.[1]
  if (named === run) return UNBOUND
  const bound = named ?? boundRun()
  if (bound === null || bound === run) return UNBOUND
  return typeof bound === "string" && bound ? bound : UNKNOWN_BOUND
}

// 도는 루프가 묶인 Run. 묶이지 않았으면 null, 모르면 UNKNOWN_BOUND 다. 막 뜨는 루프는 loop.json 을 쓸 때까지 기다린다
async function loopBound(repo: string, pid: number): Promise<string | null> {
  const deadline = Date.now() + startWaitMs()
  for (;;) {
    const state = readLoop(repo)
    if (state && Number(state.pid) === pid) {
      if (!("bound_run" in state)) return UNKNOWN_BOUND
      return typeof state.bound_run === "string" && state.bound_run ? state.bound_run : null
    }
    if (Date.now() >= deadline || !alive(pid)) return UNKNOWN_BOUND
    await sleep(POLL_MS)
  }
}

export type StartOptions = { takeOver: boolean; confirmed: string | null }

// 넘겨받기 잠금(takeover.ts 머리 주석의 「잠금」)을 기다리는 한도
const TAKEOVER_WAIT_MS = 60_000

function takeoverLock(repo: string): StateFile {
  return stateFile(repo, "takeover.lock")
}

function holdTakeover<T>(repo: string, work: () => Promise<T>): Promise<{ value: T } | null> {
  return holdLock(takeoverLock(repo), repo, TAKEOVER_WAIT_MS, work)
}

// 등록 잠금(머리 주석의 「등록 잠금」)을 기다리는 한도. 종료가 쥐는 최장 시간(STOP_WAIT_MS)보다 길다
function runsLockWaitMs(): number {
  return envMs("ORCH_LOOP_RUNS_LOCK_WAIT_SEC", (STOP_WAIT_MS + 10_000) / 1000)
}

function holdRuns<T>(repo: string, work: () => Promise<T>): Promise<{ value: T } | null> {
  return holdLock(runsLockFile(repo), repo, runsLockWaitMs(), work)
}

// 등록 잠금과 넘겨받기 잠금을 기다릴 때마다 부르는 함수. 테스트는 withLockWait 로 끼워 기다리는 사이에 다른 세션의 일을 끼운다(잠금 경합을 프로세스 없이 본다)
export type LockWait = (lock: StateFile) => Promise<void>
const lockWaits = new AsyncLocalStorage<LockWait>()

export function withLockWait<T>(wait: LockWait, action: () => T): T {
  return lockWaits.run(wait, action)
}

// 잠금을 쥐고 work 를 돈다. 한도 안에 얻지 못하면 null, 얻었으면 work 의 결과를 value 에 담는다. 죽은 pid, 다른 프로세스가 다시 받은 pid 와 오래된 빈 잠금은 회수한다.
// 재진입하지 않는다. 쥔 채 같은 잠금을 다시 잡으면 자기 pid 를 남의 것으로 보고 한도까지 기다린다
async function holdLock<T>(lock: StateFile, repo: string, waitMs: number, work: () => Promise<T>): Promise<{ value: T } | null> {
  lock.write((path) => makeParent(path, repo))
  const attempt = (path: string): "held" | "retry" | "wait" => {
    if (createLock(path)) return "held"
    const at = modifiedAt(path)
    const seen = readText(path)
    if (seen === null) return "wait"
    const text = seen.trim()
    const holder = /^\d+$/.test(text) ? Number(text) : Number.NaN
    const stale = text === "" ? !freshEmpty(path) : !Number.isFinite(holder) || !holderAlive(holder, at)
    if (!stale) return "wait"
    reclaim(path, seen, at)
    return "retry"
  }
  const deadline = Date.now() + waitMs
  for (;;) {
    const got = lock.write(attempt)
    if (got === "held") break
    if (got === "retry") continue
    if (Date.now() >= deadline) return null
    await lockWaits.getStore()?.(lock)
    await sleep(POLL_MS)
  }
  try {
    return { value: await work() }
  } finally {
    releaseLock(lock)
  }
}

// 메인 판정(takeover.ts 머리 주석). 지금 흐름으로 가면 null 이다
async function mainGate(ctx: Context, entrypoint: string, options: StartOptions): Promise<number | null> {
  // 등록이 없던 루프는 넘겨받을 것도 맞설 메인도 없다
  if (!ctx.run || registeredRuns(ctx.repo).length === 0) return null
  const held = await holdTakeover(ctx.repo, () => judgeAndTake(ctx, entrypoint, options))
  if (held === null) {
    log(`TAKEOVER-BUSY ${ctx.repo}`)
    log(`안내: 다른 세션이 이 저장소의 메인을 넘겨받는 중이다(${takeoverLock(ctx.repo)}). 끝난 뒤 다시 --start 한다`)
    return 1
  }
  return held.value
}

async function judgeAndTake(ctx: Context, entrypoint: string, options: StartOptions): Promise<number | null> {
  const run = ctx.run as string
  const main = findMain(ctx.repo)
  if (main.kind === "unknown") {
    log(`MAIN-UNKNOWN ${oneLine(main.error).slice(0, 200)}`)
    log("안내: 메인 코디네이터를 판정하지 못해 루프를 넘겨받지 않았다. Orca 가 응답하면 다시 --start 한다")
    return 1
  }
  const registered = registeredRuns(ctx.repo).map((entry) => entry.run)
  // 도는 루프가 다른 Run 의 명의로 묶였다. 이 Run 의 질문을 읽지 못하므로 이 Run 의 명의로 다시 띄워야 한다(lifecycle.ts 머리 주석의 「명의」)
  const bound = readLoop(ctx.repo)?.bound_run
  const misbound = loopStatus(ctx.repo, Date.now()).alive && typeof bound === "string" && bound !== "" && bound !== run
  // 메인이 누구든 이 Run 이 주 Run 인 루프가 옛 터미널로 돌면 다시 띄운다. 계정 전환 뒤에는 Run 목록이 옛 터미널을 가리켜 메인이 비거나 다른 Run 일 수 있다
  if (!misbound && registered.includes(run)) {
    const restarted = await restartForHandle(ctx, entrypoint, registered, options)
    if (restarted !== null) return restarted
  }
  if (main.kind === "none") {
    const drop = registered.filter((r) => r !== run)
    return drop.length > 0 || misbound ? takeOver(ctx, entrypoint, drop, null, null) : null
  }
  if (main.run === run) {
    if (options.takeOver || pendingRuns(ctx.repo).length > 0) {
      const tried = pendingRuns(ctx.repo)
      const moved = moveWorkers(ctx.repo, tried, run)
      for (const line of moved.lines) log(line)
      settlePending(ctx.repo, tried, moved.remaining, moved.workers)
    }
    // 메인은 이 Run 인데 루프가 다른 Run 의 명의로 묶였다(배포 전부터 등록된 앞 Run 이 죽었다). 이 Run 의 명의로 다시 띄운다
    return misbound
      ? takeOver(
          ctx,
          entrypoint,
          registered.filter((r) => r !== run && !main.alive.includes(r)),
          null,
          null,
        )
      : null
  }
  // 배포 전부터 등록된 Run 은 스스로 빠질 때까지 지금 흐름이다(스펙 DECISION24)
  if (registered.includes(run)) return null
  if (!options.takeOver) {
    log(`MAIN-EXISTS ${main.run} terminal=${main.terminal}`)
    log(`MAIN-REQUEST ${orchWord()} request send --to ${shQuote(ctx.repo)} --title <제목> --body <글>`)
    log(`TAKEOVER-WITH ${orchWord()} loop start --take-over --confirmed "<사용자 답>"`)
    log(`안내: 이 저장소의 메인은 Run ${main.run} 이다. 일은 MAIN-REQUEST 줄의 명령으로 요청한다. 사용자가 넘겨받기를 확인했을 때만 TAKEOVER-WITH 줄의 명령을 쓴다`)
    return 6
  }
  if (options.confirmed === null) {
    log(`TAKEOVER-CONFIRM ${main.run} terminal=${main.terminal}`)
    log(`TAKEOVER-WITH ${orchWord()} loop start --take-over --confirmed "<사용자 답>"`)
    log(`안내: 메인 Run ${main.run} 이 살아 있다. 넘겨받으면 그 Run 은 이 저장소 루프에서 빠진다. 사용자에게 묻고 답을 --confirmed "<사용자 답>" 으로 준다`)
    return 6
  }
  const drop = registered.filter((r) => r !== run && (r === main.run || !main.alive.includes(r)))
  return takeOver(ctx, entrypoint, drop, options.confirmed, main.run)
}

// Run 등록의 터미널은 다시 쓸 수 있다. 도는 프로세스의 명의는 시작 때 loop.json 에 적은 값으로 확인한다.
// 시작 전 명의 확인을 지난 터미널이 그 Run 에 묶였으면(run-current) 핸들이 다를 때 다시 띄운다.
// 계정 전환 뒤 Run 목록이 아직 옛 터미널을 코디네이터로 적고 있어도, 옛 핸들의 루프는 run-current 와 질문 조회에서 실패하기 때문이다.
// 옛 터미널의 코디네이터가 일하는 중이면(takeover.ts 의 coordinatorActivity) 옮기지 않고 LOOP-REPLACE-HELD 와 6 이다. 같은 Run 에 코디네이터가 둘이 된다.
// 사용자가 확인한 넘겨받기(--take-over --confirmed)는 그래도 옮긴다. 옮길 때 옛 터미널이 살아 있으면 먼저 LOOP-HANDLE-MOVED 를 보낸다.
async function restartForHandle(ctx: Context, entrypoint: string, registered: string[], options: StartOptions): Promise<number | null> {
  const run = ctx.run
  const terminal = process.env.ORCA_TERMINAL_HANDLE
  if (!run || !terminal) return null
  const found = running(ctx.repo)
  const state = readLoop(ctx.repo)
  if (!found || !state || Number(state.pid) !== found.pid || state.run !== run) return null
  const previous = state.terminal_handle
  if (typeof previous !== "string" || !previous || previous === terminal) return null

  if (boundRun() !== run) return null
  // 플러그인 갱신 등으로 잠금 주인이 바뀌었으면 다음 --start 에서 다시 판정한다.
  if (isStateLoop(ctx.repo, state) !== true || lockPid(lockFile(ctx.repo)) !== found.pid) return null
  const activity = coordinatorActivity(previous)
  const confirmed = options.takeOver && options.confirmed !== null
  if (!confirmed && (activity.kind === "active" || activity.kind === "unknown")) {
    const why = activity.kind === "active" ? `일하는 중(${activity.reason})` : `상태 확인 실패(${activity.error})`
    log(`LOOP-REPLACE-HELD ${previous} ${why}`)
    log(`LOOP-REBIND orca orchestration run-use --id ${shQuote(run)} --from ${shQuote(previous)}`)
    log(`TAKEOVER-WITH ${orchWord()} loop start --take-over --confirmed "<사용자 답>"`)
    log(
      `안내: 같은 Run 의 코디네이터 ${previous} 가 일하고 있어 루프를 이 터미널로 옮기지 않았다. 이 세션은 코디네이터를 맡지 않는다. LOOP-REBIND 줄로 Run 을 앞 터미널에 되돌리고, 사용자가 넘겨받기를 확인했을 때만 TAKEOVER-WITH 줄을 쓴다`,
    )
    return 6
  }
  if (activity.kind !== "gone") {
    const failed = notifyMoved(previous, terminal, run, ctx.repo)
    if (failed !== null) log(`NOTICE-FAIL LOOP-HANDLE-MOVED ${failed}`)
  }
  const stopped = await terminateLoop(ctx.repo, found.pid)
  if (stopped !== 0) return stopped

  const code = await launch(ctx, entrypoint, false, false, registered)
  if (code === 0 && readLoop(ctx.repo)?.terminal_handle === terminal) {
    log(`LOOP-RESTARTED-HANDLE ${previous} → ${terminal}`)
  }
  return code
}

// takeover.ts 머리 주석의 「차례」
async function takeOver(ctx: Context, entrypoint: string, drop: string[], confirmed: string | null, previousMain: string | null): Promise<number> {
  const run = ctx.run as string
  const stopped = await stopProcess(ctx.repo, null, true)
  if (stopped !== 0) {
    log("TAKEOVER-FAIL stop")
    log("안내: 앞 루프를 멈추지 못해 등록을 건드리지 않았다. 위 줄의 pid 를 확인한 뒤 다시 --start 한다")
    return stopped
  }
  // 지우기 전에 이 Run 을 먼저 등록한다. 등록이 비는 틈에 다른 세션이 판정 없이 등록하지 않게 한다.
  // 남기는 Run(살아 있는 배포 전 등록)보다 앞에 서야 메인이다. 그래서 그 Run 들보다 이른 시각으로 쓴다
  const kept = registeredRuns(ctx.repo).filter((entry) => entry.run !== run && !drop.includes(entry.run))
  const first = kept
    .map((entry) => Date.parse(entry.registered_at))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)[0]
  const at = first === undefined ? new Date().toISOString() : new Date(first - 1).toISOString()
  registerRun(ctx.repo, run, ctx.specsDir, false, process.env.ORCA_TERMINAL_HANDLE, at)
  for (const r of drop) unregisterRun(ctx.repo, r)
  writePending(ctx.repo, [...pendingRuns(ctx.repo), ...drop])
  for (const line of announce(ctx.repo, run, drop, confirmed, previousMain)) log(line)
  // 새 루프가 시작할 때 앞 루프의 alive_at 이전 등록을 지우는데, 남기는 Run 은 지우지 않게 넘긴다(스펙 DECISION24)
  const code = await launch(
    ctx,
    entrypoint,
    false,
    false,
    kept.map((entry) => entry.run),
  )
  if (code !== 0) {
    log("TAKEOVER-FAIL start")
    log("안내: 앞 Run 등록은 지웠고 이 Run 이 메인이다. 같은 --start 를 다시 부르면 띄우고 남은 worker 를 옮긴다")
    return code
  }
  const bound = readLoop(ctx.repo)?.bound_run
  if (typeof bound === "string" && bound !== "" && bound !== run) {
    log(`TAKEOVER-RACE ${bound}`)
    return 0
  }
  const tried = pendingRuns(ctx.repo)
  const moved = moveWorkers(ctx.repo, tried, run)
  for (const line of moved.lines) log(line)
  settlePending(ctx.repo, tried, moved.remaining, moved.workers)
  return 0
}

// 넘겨받거나 터미널을 바꿀 때 새 루프에 넘기는 남길 Run 목록(JSON 배열)
const KEEP_ENV = "ORCH_LOOP_KEEP_RUNS"

function keptRuns(env: NodeJS.ProcessEnv = process.env): Set<string> {
  try {
    const parsed = JSON.parse(env[KEEP_ENV] ?? "[]") as unknown
    return new Set(Array.isArray(parsed) ? parsed.filter((r): r is string => typeof r === "string") : [])
  } catch {
    return new Set()
  } finally {
    delete env[KEEP_ENV]
  }
}

function startBindingMismatch(repo: string, run: string): string | null {
  const other = otherLoopRepo(repo, run)
  if (other !== null) {
    return `LOOP-START-OTHER-REPO ${run} ${shQuote(other)} 에서 이 Run 의 루프가 돌고 있다. 상태 확인(ORCH_DIR= ${orchWord()} loop status --repo ${shQuote(other)}). 이 저장소에서 맡을 새 Run 을 만든다: orca orchestration run-create --objective "<목표>"`
  }
  const terminal = process.env.ORCA_TERMINAL_HANDLE
  if (!terminal) return null
  const shown = readRebindRun(run, PROBE_MS)
  if (shown.kind !== "exists" || !shown.coordinator || shown.coordinator === terminal) return null
  return `LOOP-START-OTHER-COORDINATOR ${run} terminal=${shown.coordinator} 에 묶여 있다. 이 터미널이 맡을 Run 이면 먼저 묶고 다시 시작한다: ${runRebindCommand(repo, run, shown)}`
}

function logUnbound(repo: string, run: string): void {
  const shown = readRebindRun(run, PROBE_MS)
  log(`LOOP-START-UNBOUND ${run}`)
  log(`LOOP-REBIND ${runRebindCommand(repo, run, shown)}`)
  if (shown.kind === "unknown") log(RUN_LOOKUP_NOTICE)
}

export async function start(ctx: Context, entrypoint: string, options: StartOptions = { takeOver: false, confirmed: null }): Promise<number> {
  // 살아 있는 루프가 없으면 이미 있던 등록을 느린 조회보다 먼저 새로 쓴다. 함께 --start 한 세션의 새 루프가 지우지 않게 한다(머리 주석의 「Run」)
  // 시각만 바꾸고 코디네이터 터미널과 지시서 폴더는 그대로 둔다. 명의 확인을 지나기 전에는 이 터미널을 그 Run 의 것으로 적지 않는다
  const before = ctx.run && running(ctx.repo) === null ? registeredRuns(ctx.repo).find((entry) => entry.run === ctx.run) : undefined
  const rejoin = before !== undefined
  if (rejoin) registerRun(ctx.repo, ctx.run as string, null, true)
  // 명의 확인에서 막히면 새로 쓴 시각을 되돌린다. 그사이 지워졌으면 다시 만들지 않는다
  const restore = () => {
    if (before && isRegistered(ctx.repo, before.run)) registerRun(ctx.repo, before.run, null, false, undefined, before.registered_at)
  }
  if (ctx.run) {
    // 띄운 루프는 이 프로세스의 명의를 물려받는다. 이 Run 을 읽지 못하면 띄우지도 합류하지도 않는다(머리 주석의 「명의」)
    const bound = callerFenced(ctx.run)
    if (bound !== null) restore()
    if (bound === UNBOUND) {
      logUnbound(ctx.repo, ctx.run)
      return 5
    }
    if (bound !== null) {
      log(`LOOP-START-FENCED ${ctx.run} ${bound}`)
      log(`안내: 이 터미널은 Run ${bound} 에 묶여 Run ${ctx.run} 의 질문을 읽지 못한다. Run ${ctx.run} 의 코디네이터 세션에서 --start 한다`)
      return 5
    }
    const mismatch = startBindingMismatch(ctx.repo, ctx.run)
    if (mismatch !== null) {
      restore()
      log(mismatch)
      return 5
    }
  }
  // --run 이 없거나 run-current 대신 finish.run 으로 채워져도, 메인이 없는 저장소를 묶이지 않은 터미널이 맡지 않게 한다(머리 주석의 「메인」)
  const unbound = unboundTarget(ctx)
  if (unbound !== null) {
    restore()
    logUnbound(ctx.repo, unbound)
    return 5
  }
  const code = (await mainGate(ctx, entrypoint, options)) ?? (await launch(ctx, entrypoint, true, rejoin))
  const terminal = process.env.ORCA_TERMINAL_HANDLE
  if (terminal && (code === 0 || code === 4 || code === 6)) clearOpenedMain(ctx.repo, terminal, log)
  return code
}

// 루프가 맡은 Run 이 있고 메인이 없는데 이 터미널이 묶이지 않았으면 묶을 Run(--run, 없으면 주 Run)을 낸다.
// 묶이지 않은 터미널은 어떤 Run 의 코디네이터도 아니라, 여기서 루프를 띄우거나 합류해도 메인은 계속 비어 있다.
// 명의나 메인을 읽지 못하면 막지 않는다. 메인 판정의 MAIN-UNKNOWN 과 루프의 WATCH-ERROR 가 알린다
function unboundTarget(ctx: Context): string | null {
  const target = runRebindTarget(ctx.repo, null)
  if (!target) return null
  if (boundRun() !== null) return null
  if (findMain(ctx.repo).kind !== "none") return null
  return ctx.run ?? target.run
}

// 명의와 메인 판정을 지난 뒤의 지금 흐름. 도는 루프가 있으면 합류하고, 없으면 띄운다
// 합류하려던 루프가 그사이 끝났으면(LOOP_GONE) 처음부터 한 번만 다시 돈다(머리 주석의 「등록 잠금」)
async function launch(ctx: Context, entrypoint: string, renew = true, rejoin = false, keep: string[] = []): Promise<number> {
  for (const line of worktreeSshAgentLines(ctx.repo, true)) log(line)
  for (let attempt = 0; ; attempt++) {
    const code = await launchOnce(ctx, entrypoint, renew, rejoin, keep)
    if (code !== LOOP_GONE) return code
    if (attempt > 0) {
      log("LOOP-START-FAIL 합류하려던 루프가 두 번 연달아 등록 직전에 끝났다")
      return 1
    }
  }
}

// boundRun 을 부르지 않았다는 표시. 도는 루프가 있으면 띄우지 않으므로 명의를 읽지 않는다
const NOT_PROBED = Symbol("not-probed")

async function launchOnce(ctx: Context, entrypoint: string, renew: boolean, rejoin: boolean, keep: string[]): Promise<number | typeof LOOP_GONE> {
  // 자식은 이 프로세스의 명의를 물려받는다. 명의 조회는 느릴 수 있어 등록 잠금 밖에서, 시작 대기 한도를 쓰기 전에 한 번 읽어 넘긴다(머리 주석의 「명의」)
  const bound = running(ctx.repo) ? NOT_PROBED : boundRun()
  const held = await holdRuns(ctx.repo, async () => {
    const found = running(ctx.repo)
    if (found) return { kind: "join" as const, found }
    // 잠금을 기다리는 사이 루프가 끝났다. 명의를 읽으러 처음부터 다시 돈다
    if (bound === NOT_PROBED) return { kind: "gone" as const }
    // registered_at 을 새로 쓴다. 새로 뜬 루프는 앞 루프의 alive_at 뒤에 쓴 등록을 살아 있는 세션의 것으로 보고 남긴다(머리 주석의 「Run」)
    if (ctx.run) registerRun(ctx.repo, ctx.run, ctx.specsDir, renew, process.env.ORCA_TERMINAL_HANDLE)
    return { kind: "spawned" as const, child: spawnLoop(ctx, entrypoint, bound, keep) }
  })
  if (held === null) return runsBusy(ctx.repo)
  if (held.value.kind === "join") return joinLoop(ctx, held.value.found, false, rejoin)
  if (held.value.kind === "gone") return LOOP_GONE
  const child = held.value.child
  const pid = child.pid
  const deadline = Date.now() + startWaitMs()
  while (Date.now() < deadline) {
    if (child.failed !== null) {
      log(`LOOP-START-FAIL 루프를 띄우지 못했다: ${child.failed}`)
      return 1
    }
    const state = readLoop(ctx.repo)
    if (pid !== undefined && state && Number(state.pid) === pid) {
      log(`LOOP-STARTED ${pid} run=${state.run || "-"}`)
      if (!state.run) noRunWarning(ctx.repo)
      announceAddress(ctx.repo)
      return 0
    }
    const exited = child.exited
    if (exited === 4) {
      // 동시에 --start 한 다른 세션의 루프가 먼저 잠금을 쥐었다. 그 루프에 합류한다
      const other = running(ctx.repo)
      if (other) return await joinLoop(ctx, other, true)
    }
    if (exited !== null) {
      log(`LOOP-START-FAIL 루프가 loop.json 을 쓰기 전에 종료 코드 ${exited} 로 끝났다`)
      return 1
    }
    await sleep(POLL_MS)
  }
  // 늦게라도 살아나 따로 도는 루프를 남기지 않는다. 실패로 알린 루프가 돌면 코디네이터가 모르는 루프가 된다
  if (pid !== undefined) {
    try {
      signal(pid, "SIGTERM")
    } catch {
      // 이미 끝났다
    }
  }
  log(`LOOP-START-FAIL ${startWaitMs() / 1000}초 안에 loop.json 에 pid ${pid ?? "-"} 를 쓰지 않아 끝냈다`)
  return 1
}

export type SpawnedLoop = { pid: number | undefined; exited: number | null; failed: string | null }
// --foreground 자식을 띄우는 자리. 테스트는 withLoopSpawner 로 가짜 프로세스 표의 자식을 끼운다. env 는 자식이 받을 환경 전체다
export type LoopSpawner = (ctx: Context, env: NodeJS.ProcessEnv) => SpawnedLoop
const spawners = new AsyncLocalStorage<LoopSpawner>()

export function withLoopSpawner<T>(spawner: LoopSpawner, action: () => T): T {
  return spawners.run(spawner, action)
}

// --foreground 자식을 띄운다. 끝난 코드와 띄우기 실패는 돌려준 값에 쌓인다
function spawnLoop(ctx: Context, entrypoint: string, bound: string | null | undefined, keep: string[]): SpawnedLoop {
  const env = {
    ...process.env,
    [BOUND_ENV]: JSON.stringify(bound === undefined ? {} : { run: bound }),
    [KEEP_ENV]: JSON.stringify(keep),
  }
  const injected = spawners.getStore()
  if (injected) return injected(ctx, env)
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", entrypoint, ...passArgs(ctx), "--foreground"], {
    cwd: ctx.repo,
    env,
    detached: true,
    stdio: "ignore",
  })
  const spawned: SpawnedLoop = { pid: child.pid, exited: null, failed: null }
  child.on("exit", (code, signal) => {
    spawned.exited = code ?? signalCode(signal ?? "SIGTERM")
  })
  child.on("error", (e) => {
    spawned.failed = e.message
  })
  child.unref()
  return spawned
}

// 루프를 띄운 코디네이터 터미널을 진행 중인 기능이 걸린 상대 인스턴스에 알린다(lib/distribution/address-notice.ts). 같은 상대에게 같은 터미널로는 다시 보내지 않는다.
// 사람 없는 인스턴스에서는 다시 떴다는 알림이다. 실패해도 루프 시작은 성공이고, 보내지 못한 상대는 분배 단계가 틱마다 다시 보낸다
function announceAddress(repo: string): void {
  try {
    for (const line of notifyAddress(repo, process.env.ORCA_TERMINAL_HANDLE, (url) => issueClosed(repo, url))) log(line)
  } catch (e) {
    log(`ADDRESS-NOTICE-FAIL ${oneLine(e).slice(0, 200)}`)
  }
}

// stopRun 의 결과. 줄을 찍지 않고 판정만 담는다. stop() 은 printRunStop 으로 --stop 의 줄과 종료 코드로 바꾼다(orch-loop.ts 머리 주석의 --stop)
export type RunStopResult =
  | { kind: "stopped"; pid: number }
  | { kind: "left"; pid: number | null; run: string; runs: string[] }
  | { kind: "not-registered"; run: string }
  | { kind: "not-running" }
  | { kind: "foreign"; pid: number | null; runs: string[]; caller: Caller }
  | { kind: "unknown-process"; pid: number }
  | { kind: "timeout"; pid: number }
  // 등록 잠금을 한도 안에 얻지 못해 등록도 루프도 건드리지 않았다(머리 주석의 「등록 잠금」)
  | { kind: "busy"; lock: string }

type ProcessStop = Extract<RunStopResult, { kind: "stopped" | "left" | "not-running" | "unknown-process" | "timeout" }>

// 앞선 종료가 이 Run 의 등록만 빼고 끝나지 못했는가. 종료는 등록을 뺀 뒤 신호를 보내므로, 시간 초과면 등록 없이 이 Run 을 맡던 루프만 남는다.
// 등록 파일이 하나라도 있으면(읽지 못하는 것도) 다른 Run 이 쓰는 루프일 수 있어 아니라고 본다
export function stopUnfinished(repo: string, run: string): boolean {
  const state = readLoop(repo)
  if (!Array.isArray(state?.runs) || !state.runs.includes(run)) return false
  return !namesIn(stateFile(repo, "loop-runs")).some((name) => name.endsWith(".json")) && isStateLoop(repo, state) !== false
}

// Run 하나를 빼고, 남은 Run 이 없을 때만 루프를 멈춘다. 소유 Run 대조(foreign)는 늘 한다. 줄을 찍지 않는다.
// 앞선 종료가 등록만 빼고 끝나지 못했으면(stopUnfinished) 등록을 되살리지 않고 이어서 끈다
export function stopRun(repo: string, run: string): Promise<RunStopResult> {
  return runStop(repo, run, true, true)
}

// 남의 루프라 멈추지 않았다고 알릴 때(foreign) 적는 루프의 pid. 도는 루프가 없으면 loop.json 에 남은 앞 루프의 것이다
function loopPid(repo: string): number | null {
  const found = findLoop(repo)
  return found.kind === "not-running" ? (readLoop(repo)?.pid ?? null) : found.pid
}

// checkOwner 가 false 면(--stop --force) 소유 Run 대조만 건너뛰고 나머지 판정은 같다.
// resume 이면 끝나지 못한 종료를 이어서 한다. --stop --run 은 이어서 끄지 않고 등록이 없으면 전처럼 LOOP-NOT-REGISTERED 다
async function runStop(repo: string, run: string, checkOwner: boolean, resume = false): Promise<RunStopResult> {
  const owned = isRegistered(repo, run)
  // 호출자 조회는 orca 라 느릴 수 있어 등록 잠금 밖에서 한다. 등록이 없던 Run 도 미리 읽어 둔다.
  // 잠금을 기다리는 사이 다른 세션이 그 Run 을 등록하면 잠금 안에서 다시 본 등록으로 소유를 판정해야 하기 때문이다
  const caller = checkOwner ? foreignCaller([run]) : null
  if (owned && caller !== null) return { kind: "foreign", pid: loopPid(repo), runs: [run], caller }
  const held = await holdRuns(repo, async (): Promise<RunStopResult> => {
    // 잠금 안에서 판정해야 그사이 합류한 Run 의 루프를 끄지 않는다
    const unfinished = resume && stopUnfinished(repo, run)
    if (caller !== null && (unfinished || isRegistered(repo, run))) return { kind: "foreign", pid: loopPid(repo), runs: [run], caller }
    const removed = unregisterRun(repo, run) || unfinished
    // 등록돼 있지 않던 Run 은 루프를 멈추지 않는다. Run 없이 띄운 루프는 --run 없는 --stop 으로 멈춘다
    if (!removed) return { kind: "not-registered", run }
    return processStop(repo, run)
  })
  return held === null ? { kind: "busy", lock: String(runsLockFile(repo)) } : held.value
}

// --stop 의 줄과 종료 코드. quietIdle 이면 루프가 없을 때 줄을 내지 않는다(넘겨받기)
function printRunStop(repo: string, result: RunStopResult, quietIdle = false): number {
  switch (result.kind) {
    case "not-registered":
      log(`LOOP-NOT-REGISTERED run=${result.run}`)
      return 0
    case "foreign":
      return printForeign(repo, result.pid, result.runs, result.caller)
    case "left":
      log(`LOOP-LEFT ${result.pid ?? "-"} run=${result.run} runs=${result.runs.join(",")}`)
      return 0
    case "unknown-process":
      log(`LOOP-STOP-UNKNOWN ${result.pid} ps 로 루프 프로세스인지 판정하지 못해 신호를 보내지 않았다`)
      return 1
    case "not-running":
      if (!quietIdle) log("LOOP-NOT-RUNNING")
      return 0
    case "timeout":
      log(`LOOP-STOP-TIMEOUT ${result.pid}`)
      return 1
    case "stopped":
      log(`LOOP-STOPPED ${result.pid}`)
      return 0
    case "busy":
      log(`LOOP-STOP-BUSY ${result.lock}`)
      return 1
  }
}

// orch-loop.ts 머리 주석의 --stop. run 을 주면 그 Run 만 빼고, 남은 Run 이 없을 때만 루프를 멈춘다
export async function stop(repo: string, run: string | null, all: boolean, force = false): Promise<number> {
  if (run !== null) return printRunStop(repo, await runStop(repo, run, !force))
  const runs = registeredRuns(repo).map((e) => e.run)
  if (!all) {
    if (runs.length === 0) return stopProcess(repo, null)
    const found = findLoop(repo)
    // 등록은 남긴다. 막 띄운 루프가 아직 잠금을 쥐지 않았을 수 있다. 루프가 스스로 죽었을 때처럼 다음 --start 가 정리한다
    if (found.kind === "not-running") return printRunStop(repo, found)
    // 등록이 하나뿐이어도 다른 세션의 Run 일 수 있다. --run 없이는 멈추지 않는다
    log(`LOOP-STOP-SHARED ${found.pid} runs=${runs.join(",")}`)
    log("Run 이 등록된 루프는 --run 없이 멈추지 않는다. 자기 Run 만 빼려면 --stop --run, 모두 멈추려면 --stop --all 이다")
    return 1
  }
  if (!force && runs.length > 0) {
    // --all 도 다른 Run 의 등록은 지우지 않는다. 등록이 모두 부른 세션의 Run 일 때만 지우고 멈춘다
    const caller = foreignCaller(runs)
    if (caller !== null) return printForeign(repo, loopPid(repo), runs, caller)
  }
  // 위에서 읽은 Run 만 지운다. 대조하는 사이 다른 Run 이 등록했으면 남고, stopProcess 가 신호를 보내기 전에 다시 본다
  for (const one of runs) unregisterRun(repo, one)
  return stopProcess(repo, force ? null : (runs[0] ?? "-"))
}

// 멈출 루프의 Run(runs)이 모두 부른 세션의 Run 이면 null, 아니면 부른 세션의 Run 을 낸다.
// 다른 세션이 doctor 안내를 복사해 남의 루프를 멈추고 등록까지 지운 일이 있었다(orch-loop.ts 머리 주석의 --stop)
function foreignCaller(runs: string[]): Caller | null {
  const caller = callerRun()
  if (caller.kind === "caller" && caller.run !== null && runs.every((r) => r === caller.run)) return null
  return caller
}

// 멈추지 않고 그 Run 의 코디네이터에게 알리는 명령을 내고 5 다
function printForeign(repo: string, pid: number | null, runs: string[], caller: Caller): number {
  const who = caller.kind === "unknown" ? "unknown" : (caller.run ?? "-")
  const others = runs.filter((r) => caller.kind !== "caller" || r !== caller.run)
  log(`LOOP-STOP-FOREIGN ${pid ?? "-"} runs=${runs.join(",")} caller=${who}`)
  log(
    `LOOP-STOP-NOTIFY ${ownerNotice(repo, others[0] ?? runs[0], "상주 루프를 멈춰 주세요", `${repo} 의 루프(pid ${pid ?? "-"})를 멈추거나 다시 띄워 달라. <이유>`, caller.kind === "caller" && caller.run !== null)}`,
  )
  const self = caller.kind === "unknown" ? "이 세션의 Run 을 읽지 못했다" : caller.run ? `이 세션은 Run ${caller.run} 에 묶였다` : "이 세션은 어떤 Run 에도 묶이지 않았다"
  log(
    `안내: 이 루프는 Run ${others.join(", ")} 의 것이고 ${self}. 멈추지도 등록을 지우지도 않았다. ` +
      "그 Run 의 코디네이터에게 LOOP-STOP-NOTIFY 줄의 명령으로 알린다. 사람이 일부러 멈출 때만 --force 를 붙인다",
  )
  return 5
}

// 등록 잠금을 잡지 않는다. --stop --run 은 runStop 이 쥔 잠금 안에서, 넘겨받기는 takeover.lock 안에서 부른다
async function stopProcess(repo: string, left: string | null, quietIdle = false): Promise<number> {
  return printRunStop(repo, await processStop(repo, left), quietIdle)
}

// 이 저장소에서 도는 루프. loop.json 의 pid 와 잠금의 pid 를 함께 본다. 막 뜨는 루프는 잠금만 쥐었고 loop.json 은 없거나 아직 앞 루프의 것이다.
// 다른 저장소의 루프가 그 pid 를 다시 받았으면 이 저장소의 루프로 보지 않는다
function findLoop(repo: string): { kind: "running"; pid: number } | { kind: "unknown-process"; pid: number } | { kind: "not-running" } {
  const [state, lock] = [readLoop(repo), lockFile(repo)]
  const held = lockPid(lock)
  const verdicts = [
    { pid: Number(state?.pid), loop: isStateLoop(repo, state) },
    { pid: held, loop: lock.read((path) => loopOf(repo)(held, modifiedAt(path))) },
  ]
  const pid = verdicts.find((v) => v.loop === true)?.pid
  if (pid !== undefined) return { kind: "running", pid }
  const unknown = verdicts.find((v) => v.loop === null)
  return unknown ? { kind: "unknown-process", pid: unknown.pid } : { kind: "not-running" }
}

// left 는 방금 등록을 뺀 Run 이다. 있으면 신호를 보내기 직전에 등록을 다시 본다. 다른 Run 이 남았거나 그사이 합류했으면 멈추지 않는다
async function processStop(repo: string, left: string | null): Promise<ProcessStop> {
  const found = findLoop(repo)
  const others = left === null ? [] : registeredRuns(repo).map((e) => e.run)
  // 도는 루프가 없으면 앞 루프의 pid 를 적지 않는다. 받는 쪽(session/session-wrapup.ts)이 루프가 도는지 이 값으로 안다
  if (left !== null && others.length > 0) return { kind: "left", pid: found.kind === "not-running" ? null : found.pid, run: left, runs: others }
  // 루프가 아니거나 루프인지 모르는 프로세스에 TERM 을 보내지 않는다(orch-loop.ts 머리 주석의 --stop)
  return found.kind === "running" ? terminate(found.pid) : found
}

async function terminateLoop(repo: string, pid: number): Promise<number> {
  return printRunStop(repo, await terminate(pid))
}

async function terminate(pid: number): Promise<{ kind: "stopped" | "timeout"; pid: number }> {
  try {
    signal(pid, "SIGTERM")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e
  }
  const deadline = Date.now() + STOP_WAIT_MS
  while (alive(pid)) {
    if (Date.now() >= deadline) return { kind: "timeout", pid }
    await sleep(POLL_MS)
  }
  return { kind: "stopped", pid }
}

export function status(repo: string): number {
  const found = loopStatus(repo, Date.now())
  if (!found.alive) {
    log(`LOOP-DEAD ${repo} ${found.reason}`)
    return 1
  }
  const { state } = found
  log(`LOOP-ALIVE ${state.pid} run=${state.run || "-"} last_tick=${state.last_tick || "-"} alive_at=${state.alive_at} bundle=${state.bundle_version || "-"}`)
  return 0
}

// stderr 의 마지막 원인 줄을 우선하고 없으면 stdout 의 마지막 오류 줄을 쓴다.
export function tickCause(stdout: string[], stderr: string[]): string | null {
  const relevant = (line: string) =>
    line.trim() && !/^\s+at\s/.test(line) && !/^(?:STALE-BUNDLE |Node\.js v|\(node:\d+\) (?:\[[^\]]+\] )?\w*Warning:|\(Use .*--trace-(?:warnings|deprecation|uncaught)\b)/.test(line.trim())
  const error = stderr.filter(relevant).at(-1) ?? stdout.filter((line) => relevant(line) && (line.startsWith("orch-loop:") || /오류|실패|Error/.test(line))).at(-1)
  return error?.slice(0, 200) ?? null
}

// 원인을 견주는 꼴은 core/loop-next-step.ts 가 갖는다
export { causeKey }

// 틱 자식 출력의 마지막 줄이 결과 줄이면 그 값, 아니면 null
function resultLine(out: string[]): TickResult | null {
  const last = out.at(-1)
  if (last === undefined) return null
  try {
    const parsed = JSON.parse(last) as TickResult
    return parsed && typeof parsed === "object" && typeof parsed.tick_at === "string" ? parsed : null
  } catch {
    return null
  }
}

// 틱 자식의 출력에서 결과 줄을 꺼내고 나머지를 로그로 옮긴다
function tickResult(done: RunResult, staleLogged: boolean): { result: TickResult | null; reason: string | null } {
  const out = lines(done.stdout)
  const result = resultLine(out)
  if (result) out.pop()
  for (const line of [...out, ...lines(done.stderr)]) if (!staleLogged || !line.startsWith("STALE-BUNDLE ")) log(line)
  const cause = tickCause(out, lines(done.stderr))
  const detail = cause === null ? "" : `: ${cause}`
  // 결과 줄이 있으면 종료 코드와 상관없이 낸다(머리 주석의 「틱 자식」)
  if (done.code !== 0) return { result, reason: `종료 코드 ${done.code}${detail}` }
  if (!result) return { result: null, reason: `결과 줄 없음${detail}` }
  return { result, reason: null }
}

// 루프가 볼 다른 설치본. 테스트는 withInstalled 로 정한다. 체크아웃에서 도는 테스트는 늘 설치본이 없다고 나온다
const installedScope = new AsyncLocalStorage<() => string | null>()

export function withInstalled<T>(installed: () => string | null, action: () => T): T {
  return installedScope.run(installed, action)
}

// 틱 자식 하나를 돌리고 결과를 받는다. 실제 루프는 늘 entrypoint 를 새 프로세스로 띄운다.
// 테스트는 같은 프로세스에서 틱을 부르는 함수를 넘긴다
export type TickRunner = (args: string[], opts: RunOptions) => Promise<RunResult>

// 잠금을 얻은 --foreground 가 Run 등록을 맞추고 처음 loop.json 을 쓴다. self 는 loop.json 에 적을 pid 다(테스트의 가짜 자식만 이 프로세스가 아니다)
// env 는 이 루프가 받은 환경이다(ORCH_LOOP_BOUND, ORCH_LOOP_KEEP_RUNS, ORCA_TERMINAL_HANDLE 을 읽는다)
function openState(ctx: Context, handover: { from: number; had_runs: boolean } | null, self: number, env: NodeJS.ProcessEnv = process.env): LoopState {
  // 새로 뜬 루프는 앞 루프가 마지막으로 살아 있던 때(alive_at)까지의 등록을 지운다. 끝난 세션의 Run 을 계속 맡지 않게 한다.
  // 그 뒤의 등록은 살아 있는 세션이 동시에 --start 한 것이라 남긴다. 앞 loop.json 이 없으면 지우지 않는다(머리 주석의 「Run」)
  const before = readLoop(ctx.repo)
  const cutoff = typeof before?.alive_at === "string" ? Date.parse(before.alive_at) : Number.NaN
  const restartNotices = restartEntries(before?.restart_notices)
  if (Number.isFinite(cutoff) && Date.now() - cutoff > Math.max(3 * (before?.tick_sec ?? 300), 120) * 1000) {
    for (const entry of registeredRuns(ctx.repo)) {
      restartNotices[entry.run] ??= before!.alive_at
    }
  }
  const keep = keptRuns(env)
  if (!handover)
    for (const entry of registeredRuns(ctx.repo)) {
      if (entry.run === ctx.run || keep.has(entry.run) || !Number.isFinite(cutoff)) continue
      const at = Date.parse(entry.registered_at)
      if (Number.isFinite(at) && at > cutoff) continue
      unregisterRun(ctx.repo, entry.run)
      log(`앞 루프의 Run ${entry.run} 등록을 지웠다. 그 세션이 살아 있으면 LOOP-RESTARTED 메시지나 doctor 안내를 따라 다시 등록한다`)
    }
  if (!handover && ctx.run) registerRun(ctx.repo, ctx.run, ctx.specsDir)
  const runs = registeredRuns(ctx.repo).map((entry) => entry.run)
  const previous = readLoop(ctx.repo)
  const errors = errorEntries(previous?.errors)
  const ci = ciEntries(previous?.ci)
  const stalls = stallEntries(previous?.stalls)
  // 뒤의 --start 가 합류를 판정할 수 있게 이 프로세스가 묶인 Run 을 적는다. 읽지 못하면 적지 않는다(머리 주석의 「명의」)
  const bound = inheritedBound(env)
  const now = iso()
  const state: LoopState = {
    pid: self,
    bundle_version: bundleVersion(ownBundle()),
    ...(bound === undefined ? {} : { bound_run: bound }),
    ...(env.ORCA_TERMINAL_HANDLE ? { terminal_handle: env.ORCA_TERMINAL_HANDLE } : {}),
    run: runs[0] ?? ctx.run,
    runs,
    repo: ctx.repo,
    tick_sec: ctx.tickSec,
    restart_notices: restartNotices,
    started_at: now,
    alive_at: now,
    last_tick: null,
    ticks: 0,
    errors: { ...errors },
    ci,
    stalls,
  }
  writeLoop(ctx.repo, state)
  return state
}

// 테스트의 가짜 프로세스 표(withLoopSpawner)가 띄운 --foreground 자식의 시작을 이 프로세스에서 한다. 틱은 돌지 않는다.
// 잠금을 얻으면 loop.json 을 쓰고 null, 살아 있는 다른 루프가 쥐었으면 그 pid 다. env 는 자식이 받았을 환경이다
export async function openLoopAs(ctx: Context, self: number, env: NodeJS.ProcessEnv): Promise<number | null> {
  const holder = await takeLock(lockFile(ctx.repo), ctx.repo, null, self)
  if (holder !== null) return holder
  openState(ctx, null, self, env)
  return null
}

// 앞 루프가 남긴 이 저장소의 틱이 끝나기를 기다린다(머리 주석의 「앞 루프가 남긴 틱」). 목록을 읽지 못하면 기다리지 않는다
const ownerScript = fileURLToPath(new URL("./launch-owner.ts", import.meta.url))

async function oldTicks(repo: string): Promise<number[]> {
  const result = await runAsync(scriptCommand(ownerScript, ["ticks", repo]), { cwd: repo, group: true })
  // 목록을 못 읽어도 각 틱 앞에서 다시 심사할 때까지 시작을 열지 않는다.
  try {
    const pids = JSON.parse(result.stdout)
    if (result.code === 0 && Array.isArray(pids) && pids.every(Number.isInteger)) return pids
  } catch {
    /* 다음 심사로 넘긴다 */
  }
  return []
}

async function waitOldTicks(repo: string, injected: boolean): Promise<void> {
  const left = () => pids.filter((pid) => pid !== process.pid && alive(pid))
  const pids = injected ? tickPids(processes() ?? [], repo) : await oldTicks(repo)
  if (left().length === 0) return
  const waitMs = envMs("ORCH_LOOP_OLD_TICK_WAIT_SEC", 60)
  log(`앞 루프가 남긴 틱(pid ${left().join(", ")})이 끝나기를 기다린다`)
  const deadline = Date.now() + waitMs
  while (left().length > 0 && !exitScope().exiting) {
    if (Date.now() >= deadline) {
      log(`LOOP-OLD-TICK ${left().join(",")} 앞 루프의 틱이 ${waitMs / 1000}초 안에 끝나지 않아 함께 돈다`)
      return
    }
    await sleep(POLL_MS)
  }
}

export async function foreground(ctx: Context, once: boolean, interval: number, entrypoint: string, tickRunner?: TickRunner): Promise<number> {
  const tickOnce: TickRunner = tickRunner ?? ((args, opts) => runAsync(scriptCommand(entrypoint, args), opts))
  const runTick: TickRunner = (args, opts) => tickOnce(args, { ...opts, env: { ...opts.env, [PARENT_ENV]: String(process.pid) } })
  let handover: { from: number; had_runs: boolean } | null = null
  try {
    const parsed = JSON.parse(process.env[HANDOVER_ENV] ?? "null")
    if (parsed && Number.isInteger(parsed.from) && parsed.from > 0 && typeof parsed.had_runs === "boolean") handover = parsed
  } catch {
    /* 읽지 못한 환경 값은 보통 시작으로 처리한다 */
  }
  delete process.env[HANDOVER_ENV]
  const update = newSelfUpdate()
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
  const installed = installedScope.getStore() ?? (() => currentBundle(ownBundle(), configDir))
  exitScope().graceMs = TICK_STOP_GRACE_MS
  const file = stateFile(ctx.repo, "loop.log")
  setLogFile(file)
  file.write((path) => makeParent(path, ctx.repo))
  if (ctx.run) {
    const found = waiterPids(ctx.run)
    if (found.ok) for (const pid of found.pids) log(`WAITER-LEFT ${pid}: 옛 대기를 직접 종료한다: kill ${pid}`)
  }
  const lock = lockFile(ctx.repo)
  const lostTo = (holder: number): number => {
    log(`LOOP-RUNNING ${holder} run=${runOf(readLoop(ctx.repo), holder)}`)
    return 4
  }
  const old = readLoop(ctx.repo)
  const previous: Previous[] = []
  if (old?.pid) previous.push({ pid: Number(old.pid), since: Date.parse(old.started_at ?? "") })
  if (handover?.from && !previous.some((p) => p.pid === handover.from)) previous.push({ pid: handover.from, since: Date.now() })
  const generation = randomUUID()
  const holder = await takeLock(lock, ctx.repo, handover?.from ?? null)
  if (holder !== null) return lostTo(holder)
  process.on("exit", () => releaseLock(lock))
  // 플러그인 갱신으로 새 번들의 루프가 뜨면 진입점을 거치지 않는다. 이 번들의 기본값으로 설정 참고 파일을 맞춘다(실패해도 루프는 돈다)
  refreshInChild(ctx.repo, fileURLToPath(new URL("..", import.meta.url)))
  // 작업 폴더의 이동을 아는 루프라는 표시. 저장소의 checkout 에서 도는 루프는 파일이 새로워져도 옛 코드로 돌 수 있어, 경로가 아니라 이 표시로 본다
  await markSession(process.pid, { fresh: true })
  const state = openState(ctx, handover, process.pid)
  // 다시 시작 알림은 보내면 loop.json 의 기록에서도 지운다. 같은 객체다
  const restartNotices = (state.restart_notices ??= {})
  let runs = state.runs ?? []
  // 등록된 Run 이 있던 루프는 마지막 Run 이 빠지면 끝난다. 처음부터 Run 이 없던 루프는 --stop 까지 돈다(머리 주석의 「Run」)
  let hadRuns = handover?.had_runs || runs.length > 0
  // 이 쓰기 전의 stderr(설정 오류로 2 로 끝나는 경우)는 부모가 handover.err 에서 읽는다. 그 뒤로는 캡처 파일에 쓰지 않는다.
  if (handover) releaseHandoverStderr()
  if (runs.length === 0 && !ctx.run) log("경고: Run id 가 없어 질문 확인을 건너뛴다. --run 이나 finish.run 으로 준다")
  // 잠금을 다른 루프에 잃었으면 그 루프의 loop.json 을 덮지 않는다. 루프는 다음 틱 앞에서 끝난다
  const save = () => {
    const owner = lockPid(lock)
    if (Number.isNaN(owner) || owner === process.pid) writeLoop(ctx.repo, state)
    if (unsaved) log("LOOP-SAVED loop.json 을 다시 썼다. 틱을 잇는다")
    unsaved = false
  }
  // 틱 결과를 아직 loop.json 에 쓰지 못했다(머리 주석의 「loop.json」)
  let unsaved = false
  const saveResult = () => {
    try {
      save()
    } catch (e) {
      if (once) throw e
      if (unsaved) return
      unsaved = true
      const text = `${basename(ctx.repo)} 루프: 틱 결과를 loop.json 에 쓰지 못했다. 다시 쓸 때까지 다음 틱을 미룬다: ${oneLine(e)}`
      log(`LOOP-UNSAVED ${text}`)
      // 기다리는 동안 상태 조회는 응답 없음만 보여 준다. 이유를 한 번 알리고, 알리지 못해도 기다린다
      try {
        for (const run of registeredRuns(ctx.repo)) {
          try {
            sendNotice("LOOP-UNSAVED", null, text, run.run, ctx.repo)
          } catch (error) {
            log(`NOTICE-FAIL LOOP-UNSAVED ${oneLine(error)}`)
          }
        }
      } catch (error) {
        log(`NOTICE-FAIL LOOP-UNSAVED ${oneLine(error)}`)
      }
    }
  }
  // 쓰지 못한 결과를 생존 타이머가 다시 쓸 때까지 기다린다. 그사이 대상 폴더가 사라지면 거짓이다
  const saved = async (): Promise<boolean> => {
    while (unsaved) {
      await sleep(POLL_MS)
      if (missingRepo(ctx.repo)) return false
    }
    return true
  }
  let timer: ReturnType<typeof setInterval> | null = null
  const stopTimer = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  const startTimer = () => {
    stopTimer()
    timer = setInterval(() => {
      // 폴더가 없으면 loop.json 쓰기가 상태 폴더를 다시 만든다(머리 주석의 「대상 폴더」)
      if (missingRepo(ctx.repo)) return
      state.alive_at = iso()
      try {
        save()
      } catch (e) {
        log(`orch-loop: loop.json 에 alive_at 을 쓰지 못했다: ${oneLine(e)}`)
      }
    }, interval * 1000)
  }
  startTimer()
  // 느린 틱(머리 주석의 「틱 자식」). split 이 거짓이면 틱 자식 하나가 모든 단계를 돈다
  const split = !once && ctx.slowSec !== null
  let slow: Promise<void> | null = null
  let slowPid: number | undefined
  let slowAt = Number.NEGATIVE_INFINITY
  // 남은 GitHub 한도가 낮으면 slow_sec 에 배수를 곱해 느린 틱을 늦춘다(lib/github/gh.ts 의 ghBudgetSlowdown). 첫 느린 틱은 바로 띄운다.
  // 배수가 바뀔 때만 GH-SLOWDOWN 한 줄을 남긴다. 언제 읽고 띄울지는 core/loop-next-step.ts 의 slowTickStep 이 정한다
  let slowFactor = 1
  const budgetFactor = (): number => {
    const slowdown = ghBudgetSlowdown(ctx.repo)
    if (slowdown.factor !== slowFactor) log(slowdownLine(slowdown, "느린 틱(정리, 보드 동기화)"))
    return (slowFactor = slowdown.factor)
  }
  const slowDue = (): boolean => {
    const at = { periodMs: split ? (ctx.slowSec as number) * 1000 : null, running: slow !== null, elapsedMs: Date.now() - slowAt }
    const step = slowTickStep({ ...at, factor: null })
    return (step === "read-budget" ? slowTickStep({ ...at, factor: budgetFactor() }) : step) === "start"
  }
  // 틱이 끝난 이유를 errors 에 적고, 원인이 바뀌었으면 알린다. 알리지 못했으면 적지 않아 다음 틱의 같은 실패가 다시 알린다
  const noteReason = (source: "tick" | "slow-tick", reason: string | null): void => {
    const key = state.run ? `${source}@${state.run}` : source
    if (reason !== null) log(`WATCH-ERROR ${source}: ${reason}`)
    if (failureStep(state.errors[key], reason) === "tell") {
      try {
        sendNotice("WATCH-ERROR", null, `${source}: ${reason}`, state.run, ctx.repo)
      } catch (e) {
        log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
        return
      }
    }
    state.errors[key] = reason
  }
  // 잠금을 잃어 끝내는 중이다. 이 루프가 끊은 느린 틱을 실패로 알리지 않는다
  let lost = false
  const runSlow = (n: number): Promise<void> =>
    runTick([...passArgs(ctx), "--tick", "--tick-number", String(n), "--slow"], {
      cwd: ctx.repo,
      timeoutMs: slowTickLimitMs(ctx.slowSec as number),
      group: true,
      spawned: (pid) => {
        slowPid = pid
      },
    })
      .then((done) => {
        if (lost || missingRepo(ctx.repo)) return
        const parsed = tickResult(done, update.target !== null)
        const { result } = parsed
        const reason = done.timedOut ? `${Math.round(slowTickLimitMs(ctx.slowSec as number) / 1000)}초를 넘겨 끊었다` : parsed.reason
        if (result) for (const [source, value] of Object.entries(result.errors ?? {})) state.errors[source] = value ?? null
        noteReason("slow-tick", reason)
        dropStaleErrors(state.errors, runs, state.run)
        if (missingRepo(ctx.repo)) return
        saveResult()
      })
      .catch((e) => log(`orch-loop: 느린 틱을 마무리하지 못했다: ${oneLine(e)}`))
      .finally(() => {
        slowPid = undefined
        slow = null
      })
  // 새 버전으로 다시 뜰지 정한다(self-update.ts 의 decide). 기다리는 이유가 바뀔 때만 한 줄을 남긴다
  const judgeUpdate = (lastCode: number): UpdateAnswer => {
    const next = decide({ ...update, now: Date.now(), busy: update.target ? busyReason(ctx.repo) : null, lastCode })
    if (next.kind === "wait" && next.reason !== update.waitReason) {
      log(`LOOP-STALE-WAIT ${next.reason}`)
      update.waitReason = next.reason
    }
    return next.kind
  }
  const checks = overlapChecks((r, ms, signal) => executeStart(r, ms, launchCodex, signal))
  // 이 루프가 끝나야 하면(넘겼거나 다른 루프에 잠금을 잃었다) 참이다. 거짓이면 이 진입점을 다시 시도하지 않고 계속 돈다
  const handOverTo = async (target: string, quiet = false): Promise<boolean> => {
    await checks.stop()
    const outcome = await handOver({
      ctx,
      state,
      lock,
      entry: heirEntry(target),
      hadRuns,
      stopTimer,
      startTimer,
      oldVersion: state.bundle_version || "-",
      newVersion: bundleVersion(target) || "-",
      oldBundle: ownBundle(),
      newBundle: target,
      lockPid,
      createLock,
      args: passArgs(ctx),
      waitMs: startWaitMs(),
      onHeir: (pid) => previous.push({ pid, since: Date.now() }),
      noticeSuffix: pluginUpdateNoticeSuffix(readUpdateReport(updateStateDir()), bundleVersion(target)),
      quiet,
    })
    if (outcome !== "failed") return true
    update.failed = heirEntry(target)
    return false
  }
  // 등록된 Run 에 모두 알린다. 한 곳에라도 보냈으면 참이다
  const tellRuns = (kind: string, text: string): boolean => {
    let sent = false
    for (const run of registeredRuns(ctx.repo)) {
      try {
        sendNotice(kind, null, text, run.run, ctx.repo)
        sent = true
      } catch (e) {
        log(`NOTICE-FAIL ${kind} ${oneLine(e)}`)
      }
    }
    return sent
  }
  // 상태를 새 배치로 옮긴다(state-move-tick.ts)
  const moveState = (): void => moveStateTick(ctx.repo, { log, notify: tellRuns })
  // 작업 폴더의 이름을 바꾸거나 그 결과를 알린다(folder-move-tick.ts). 참이면 자신을 다시 띄운다. 알릴 Run 이 없으면 loop.log 로 충분하다
  const moveFolder = (): Promise<boolean> => moveFolderTick(ctx.repo, { log, notify: (kind, text) => registeredRuns(ctx.repo).length === 0 || tellRuns(kind, text) })
  // 빠른 틱의 결과를 다룬 뒤의 일을 core/loop-next-step.ts 의 afterTickStep 이 정한 차례로 한다. 루프를 끝낼 종료 코드를 내고, 이어 돌면 null 이다
  const settle = async (lastCode: number): Promise<number | null> => {
    let answer: UpdateAnswer | null = null
    for (;;) {
      const halted = missingRepo(ctx.repo)
      // 등록은 넘기기 직전에만 새로 읽는다. 끝내는 중이면 폴더가 없을 수 있어 읽지 않는다
      const left = !halted && answer === "go" ? registeredRuns(ctx.repo).length : runs.length
      switch (afterTickStep({ once, stopping: halted, unsaved, slowRunning: slow !== null, update: answer, hadRuns, runs: left })) {
        case "end":
          return 0
        case "stop":
          return signalCode(stopping() ?? "SIGTERM")
        case "wait-save":
          if (!(await saved())) return signalCode(stopping() ?? "SIGTERM")
          break
        case "judge-update":
          answer = judgeUpdate(lastCode)
          break
        case "wait-slow":
          await slow
          break
        case "hand-over":
          return (await handOverTo(update.target as string)) ? 0 : null
        case "move-state":
          moveState()
          return (await moveFolder()) && (await handOverTo(ownBundle(), true)) ? 0 : null
        case "rest":
          return null
      }
    }
  }
  let lastHold: { reason: string | null; notified: string[] } = { reason: null, notified: [] }
  const canStart = () => {
    if (exitScope().exiting || stopping() || lockPid(lock) !== process.pid) return false
    const registered = readRunEntries(ctx.repo)
    return registered.ok && (!hadRuns || registered.entries.length > 0)
  }
  const checkOwner = async () => {
    const result = await runAsync(
      scriptCommand(ownerScript, [
        JSON.stringify({ repo: ctx.repo, parent: process.pid, slow: slowPid, check: checks.pid(), previous, runs: [...(old?.runs ?? []), old?.run, ctx.run].filter(Boolean), ...lastHold }),
      ]),
      { cwd: ctx.repo, group: true },
    )
    if (result.code === 0) {
      try {
        const answer = JSON.parse(result.stdout.trim().split("\n").at(-1)!)
        if (Array.isArray(answer.notified)) {
          lastHold = answer
          if (answer.reason === null) {
            previous.length = 0
            return canStart()
          }
          log(`LAUNCH-WAIT-OWNER ${answer.reason}`)
          return false
        }
      } catch {
        /* 조회 실패는 시작 보류다 */
      }
    }
    lastHold = { reason: "이전 담당을 조회하는 자식의 응답이 없다", notified: [] }
    log("LAUNCH-WAIT-OWNER 이전 담당 확인에 실패해 새 시작을 보류한다")
    return false
  }
  const retention = retentionTimer(ctx.repo, canStart, log)
  const refresh = once || tickRunner ? null : refreshWatcher(ctx.repo, log)
  const pluginHooks = once ? null : watchPluginHookTrust(ctx.repo, log)
  try {
    if (!handover) await waitOldTicks(ctx.repo, Boolean(tickRunner))
    for (let n = 1; ; n++) {
      if (missingRepo(ctx.repo)) return signalCode(stopping() ?? "SIGTERM")
      // 루프 셋 이상이 함께 시작하면 얻은 잠금을 다른 루프가 회수하고 셋째가 새로 만들 수 있다(머리 주석의 「한 저장소에 하나」)
      const owner = await takeLock(lock, ctx.repo)
      if (owner !== null) {
        lost = true
        if (slow) await exitScope().hooks.stopChildren("SIGTERM", TICK_STOP_GRACE_MS)
        return lostTo(owner)
      }
      const runsNext = () => {
        runs = registeredRuns(ctx.repo).map((entry) => entry.run)
        return runsStep({ hadRuns, runs: runs.length, slowRunning: slow !== null })
      }
      let step = runsNext()
      while (step === "wait-slow") {
        await checks.stop()
        await slow
        step = runsNext()
      }
      if (step === "end") {
        log("LOOP-EMPTY 등록된 Run 이 없어 루프를 끝낸다")
        return 0
      }
      if (n === 1) retention.check()
      hadRuns ||= runs.length > 0
      state.runs = runs
      state.run = runs[0] ?? ctx.run
      for (const [run, since] of Object.entries(restartNotices)) {
        try {
          sendNotice("LOOP-RESTARTED", null, `${since} 부터 멈춰 있었다`, run, ctx.repo)
          delete restartNotices[run]
        } catch (e) {
          log(`NOTICE-FAIL LOOP-RESTARTED ${oneLine(e)}`)
          // 앞 루프의 등록을 뺀 Run 은 더 맡지 않는다. 실패한 알림을 다음 틱이나 시작으로 넘기지 않는다.
          if (!isRegistered(ctx.repo, run)) delete restartNotices[run]
        }
      }
      // 느린 틱의 결과를 쓰지 못한 것은 여기서 기다린다
      if (!(await saved())) return signalCode(stopping() ?? "SIGTERM")
      refresh?.tick()
      if (slowDue()) {
        slowAt = Date.now()
        log(`slow-tick ${n} ${iso()}`)
        slow = runSlow(n)
      }
      log(`tick ${n} ${iso()}`)
      await markSession(process.pid)
      const tick = generation + "-" + n
      const allowed = tickRunner ? false : await checkOwner()
      const args = [...passArgs(ctx), "--tick", "--tick-number", String(n), ...(split ? ["--fast"] : [])]
      const gate = checks.begin(
        tick,
        ctx.repo,
        once || !allowed ? 0 : ctx.tickSec * 1000,
        () => allowed && canStart(),
        (opts) => runTick(args, { ...opts, cwd: ctx.repo, timeoutMs: NO_LIMIT_MS, group: true }),
      )
      const done = await runTick(args, {
        cwd: ctx.repo,
        timeoutMs: NO_LIMIT_MS,
        group: true,
        ...(tickRunner
          ? {}
          : {
              env: {
                ORCH_START_TICK: tick,
                ORCH_START_HOLD: allowed ? "" : "1",
                ORCH_OWNER_NOTICE: !allowed && !lastHold.notified.length ? (lastHold.reason ?? "루프 잠금이나 등록을 확인하지 못했다") : undefined,
              },
              ipc: gate.connect,
            }),
      }).finally(gate.close)
      // 신호로 끝내는 중이면 끊긴 틱을 실패로 알리지 않는다
      if (missingRepo(ctx.repo)) return signalCode(stopping() ?? "SIGTERM")
      // 결과는 바로 저장한다. 아래의 플러그인 갱신이 길어지는 동안 루프가 끝나면 다음 루프가 이미 보낸 알림을 다시 보낸다
      const ticked = resultLine(lines(done.stdout))
      if (ticked) {
        state.last_tick = ticked.tick_at
        for (const [source, value] of Object.entries(ticked.errors ?? {})) state.errors[source] = value ?? null
        // 열린 PR 을 읽지 못한 틱은 ci 가 없다. 그때는 이전 값을 둔다
        if (isObject(ticked.ci)) state.ci = ciEntries(ticked.ci)
        // 멈춤 확인이 실패한 틱은 stalls 가 없다. 그때도 이전 값을 둔다
        if (isObject(ticked.stalls)) state.stalls = stallEntries(ticked.stalls)
        saveResult()
      }
      if (!once) {
        try {
          await checkPluginUpdates(ctx.repo, (report) => {
            let sent = false
            for (const run of registeredRuns(ctx.repo)) {
              try {
                sendNotice("PLUGIN-UPDATE-FAIL", null, updateSummary(report), run.run, ctx.repo)
                sent = true
              } catch (e) {
                log(`NOTICE-FAIL PLUGIN-UPDATE-FAIL ${oneLine(e)}`)
              }
            }
            return sent
          })
        } catch (e) {
          log(`PLUGIN-UPDATE-FAIL ${oneLine(e)}`)
        }
        pluginHooks?.tick()
        // 하루 한 번 새 모델과 같은 계열의 새 세대를 본다(model-watch.ts 머리 주석). 알림은 등록된 Run 모두에 보낸다
        try {
          watchModels(ctx.repo, {
            notify: ({ kind, text }) => {
              log(`${kind} ${text}`)
              for (const run of registeredRuns(ctx.repo)) {
                try {
                  sendNotice(kind, null, text, run.run, ctx.repo)
                } catch (e) {
                  log(`NOTICE-FAIL ${kind} ${oneLine(e)}`)
                }
              }
            },
          })
        } catch (e) {
          log(`MODEL-WATCH-FAIL ${oneLine(e)}`)
        }
        // 모델 감지 다음에 하루 한 번 배정 비율과 기본 후보를 저장한다. 예상한 실패는 refresh 가 로그하고, 여기서는 그 밖의 예외만 삼킨다.
        try {
          refreshRoutingPolicy()
        } catch (e) {
          log(`ROUTING-POLICY-FAIL ${oneLine(e)}`)
        }
        const changed = observe(update, installed(), Date.now(), ownBundle())
        if (changed) log(changed)
      }
      const { reason } = tickResult(done, update.target !== null)
      state.ticks = n
      noteReason("tick", reason)
      // 아래의 연속 실패 알림은 Run 이 있을 때만 센다
      const tickKey = `tick@${state.run}`
      if (state.run && watchStreak(ctx.repo, tickKey, reason === null ? null : causeKey(reason))) {
        try {
          sendNotice("WATCH-ERROR", null, `${basename(ctx.repo)} 루프: tick: ${reason}`, state.run, ctx.repo, true)
          markStreakSent(ctx.repo, tickKey)
        } catch (e) {
          log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
        }
      }
      dropStaleErrors(state.errors, runs, state.run)
      if (missingRepo(ctx.repo)) return signalCode(stopping() ?? "SIGTERM")
      state.alive_at = iso()
      saveResult()
      const code = await settle(done.code)
      if (code !== null) return code
      retention.check()
      await sleep(ctx.tickSec * 1000)
    }
  } finally {
    retention.stop()
    await checks.stop()
    refresh?.close()
    pluginHooks?.close()
    stopTimer()
  }
}

// 끝내기(머리 주석의 「틱 자식」 「대상 폴더」). 신호, 부모 KILL, --repo 폴더 삭제, 잡지 않은 예외가 모두 shutDown 으로 와서
// 넘겨받는 중인 새 루프에 TERM, 진행 중인 자식(틱 자식 그룹, 정리 명령, 핸들러 그룹) 정리, 종료 코드로 끝내기 차례로 간다. 한 번만 돈다.
// 그냥 끝내면 자식이 남는다. 테스트는 withExit 로 정리와 끝내기를 바꿔 끼워 그 차례와 종료 코드를 본다(실제 프로세스를 띄우지 않는다)
export type ExitHooks = {
  heir: () => number | null
  kill: (pid: number, signal: NodeJS.Signals) => void
  stopChildren: (signal: NodeJS.Signals, graceMs: number) => Promise<void>
  exit: (code: number) => void
}
type ExitScope = { hooks: ExitHooks; exiting: boolean; graceMs: number }

const processExit: ExitScope = {
  hooks: { heir: () => pendingHeir(), kill: (pid, sig) => process.kill(pid, sig), stopChildren: (sig, ms) => stopChildren(sig, ms), exit: (code) => process.exit(code) },
  exiting: false,
  // 신호를 받았을 때 자식에 TERM 뒤 KILL 까지 주는 유예. --foreground 의 부모만 늘린다(머리 주석의 「틱 자식」)
  graceMs: STOP_GRACE_MS,
}
const exitScopes = new AsyncLocalStorage<ExitScope>()

function exitScope(): ExitScope {
  return exitScopes.getStore() ?? processExit
}

// action 안의 끝내기를 hooks 로 돈다. 끝내는 중인지와 유예는 이 범위에서 새로 시작한다
export function withExit<T>(hooks: ExitHooks, action: () => T): T {
  return exitScopes.run({ hooks, exiting: false, graceMs: STOP_GRACE_MS }, action)
}

// reason 이 신호면 128 + 신호 번호, fatal(잡지 않은 예외)이면 1 로 끝낸다
export function shutDown(reason: NodeJS.Signals | "fatal"): void {
  const scope = exitScope()
  if (scope.exiting) return
  scope.exiting = true
  const signal = reason === "fatal" ? "SIGTERM" : reason
  if (reason !== "fatal") {
    const pending = scope.hooks.heir()
    if (pending !== null) {
      try {
        scope.hooks.kill(pending, "SIGTERM")
      } catch {
        /* 이미 끝났다 */
      }
    }
  }
  void scope.hooks.stopChildren(signal, scope.graceMs).finally(() => scope.hooks.exit(reason === "fatal" ? 1 : signalCode(signal)))
}

function onSignal(signal: NodeJS.Signals): void {
  shutDown(signal)
}

// 이미 끝내는 중이거나 --repo 폴더가 없으면 true. 폴더가 없으면 상태 파일을 쓰지 않고 끝낸다(머리 주석의 「대상 폴더」).
// true 인 호출자는 틱을 띄우거나 loop.json 을 쓰지 않고 돌아간다. 로그 파일이 그 폴더 안에 있으면 파일 쓰기는 실패하고 stdout 에 남는다.
export function missingRepo(repo: string): boolean {
  if (exitScope().exiting) return true
  if (existsSync(repo)) return false
  log(`LOOP-REPO-GONE ${repo}`)
  shutDown("SIGTERM")
  return true
}

// 틱 자식의 부모(--foreground)가 사라졌는지. 부모가 넘긴 pid(start)에서 지금 부모(now)가 바뀌었거나 그 pid 가 죽었으면 사라진 것이다.
// 부모가 KILL 로 죽으면 고아가 된 틱 자식은 init 같은 다른 부모 밑으로 옮겨 ppid 가 바뀐다(머리 주석의 「틱 자식」)
export function parentGone(start: number, now: number, isAlive: (pid: number) => boolean = alive): boolean {
  return now !== start || !isAlive(start)
}

// --foreground 가 틱 자식에게 자기 pid 를 넘기는 환경 변수. 틱 자식이 부모를 보기 전에 부모가 죽으면 process.ppid 는 이미 다른 부모다
export const PARENT_ENV = "ORCH_LOOP_PARENT"

// 넘겨받은 부모 pid. 손자에게 물려주지 않게 지운다. 손으로 부른 --tick 처럼 없으면 null 이다
export function givenParent(): number | null {
  const given = Number(process.env[PARENT_ENV])
  delete process.env[PARENT_ENV]
  return Number.isInteger(given) && given > 0 ? given : null
}

export type ParentWatch = { ppid: () => number; isAlive: (pid: number) => boolean; everyMs: number }

// stop 은 타이머를 멈춘다. pause 는 단계 사이에 부른다. 이벤트 루프에 한 번 양보해 밀린 신호와 타이머를 받고, 다음 단계를 시작해도 되면 true 다
export type ParentGuard = { stop: () => void; pause: () => Promise<boolean> }

// 틱 자식이 부모가 사라졌는지 everyMs 마다와 단계 사이마다 보고, 사라졌으면 SIGHUP 을 받은 것처럼 끝낸다(머리 주석의 「틱 자식」)
export function watchParent(watch: ParentWatch = { ppid: () => process.ppid, isAlive: alive, everyMs: PARENT_POLL_MS }, parent = watch.ppid()): ParentGuard {
  const check = () => {
    if (!parentGone(parent, watch.ppid(), watch.isAlive)) return
    clearInterval(timer)
    // stdout 을 읽던 부모가 없다. 쓰기 오류가 잡지 않은 예외가 되어 끝내기를 방해하지 않게 버린다
    process.stdout.on("error", () => {})
    process.stderr.on("error", () => {})
    shutDown("SIGHUP")
  }
  const timer = setInterval(check, watch.everyMs)
  timer.unref()
  const pause = async () => {
    await nextTurn()
    if (!exitScope().exiting) check()
    return !exitScope().exiting
  }
  return { stop: () => clearInterval(timer), pause }
}

function fatal(e: unknown): void {
  log(`orch-loop: ${(e as Error)?.stack ?? String(e)}`)
  shutDown("fatal")
}

// 신호와 잡지 않은 예외의 처리기를 건다. --foreground 와 --tick 만 부른다
export function handleSignals(): void {
  process.on("SIGTERM", onSignal)
  process.on("SIGINT", onSignal)
  process.on("SIGHUP", onSignal)
  process.on("uncaughtException", fatal)
  process.on("unhandledRejection", fatal)
}
