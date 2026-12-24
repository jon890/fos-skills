// 머지 큐를 걸면서 PR 마다 머지 뒤 마무리(`finish-pr.ts`)도 함께 건다.
//
// 머지 큐만 걸면 머지 뒤의 worker 정리, 배포 확인, 업무 완료, 보드 갱신이 코디네이터의 기억에 달린다.
// 이 명령이 그 일을 기본 절차로 만든다. 사용자가 말하지 않아도 머지 큐는 이 명령으로 건다.
//
// 사용법:
//     merge-with-finish.ts [래퍼 옵션] [merge_queue.ts 옵션] PR[!|~][:머지 전 명령] ...
//     --declined-bot PR번호:지적ID:RunID:질문ID 는 머지 큐에 넘긴다. 여러 번 줄 수 있다.
//
//     0. PR 마다 머지 큐 실행권(lib/queue/pr-claim.ts 의 queue)을 잡는다. 같은 PR 을 다른 머지 큐(상주 루프의 자동 머지, 다른 코디네이터 호출)가
//        이미 맡았으면 `QUEUE-DUP <PR> 이미 진행 중이다: pid <pid> <시작 시각> <명령과 Run>` 을 내고 마무리도 머지 큐도 걸지 않고 4 로 끝난다.
//        머지와 마무리는 진행 중인 쪽이 끝낸다. 인자의 PR 가운데 하나만 겹쳐도 아무것도 걸지 않는다. 겹친 PR 을 빼고 다시 부른다.
//        번호가 낮은 PR 부터 잡고 처음 막힌 PR 에서 멈추므로 줄은 그 PR 하나만 나온다(lib/queue/pr-claim.ts 의 claimPrs)
//        쥔 쪽이 살아 있는지 읽지 못하면(ps 실패) `QUEUE-CLAIM-FAIL <이유>` 와 1 로 끝난다. 아무것도 걸지 않았으니 같은 명령을 다시 부른다.
//        실행권은 이 프로세스가 끝날 때 놓고, 죽으면 다음 호출이 회수한다. 큐가 보류로 뺀 PR 의 실행권은 자식 큐가 그 자리에서 놓는다. 자식 머지 큐에는 ORCH_QUEUE_CLAIM_TOKEN 으로 넘긴다.
//        SIGTERM, SIGINT, SIGHUP 을 받으면 자식 머지 큐에 넘기고 그 종료를 기다린 뒤 끝난다. 실행권을 놓은 채 자식 큐만 남지 않게 하려는 것이다
//     1. PR 마다 `finish-pr.ts` 를 백그라운드로 시작한다. 출력은 <로그 폴더>/finish-<PR>.out 이다.
//        띄우기 전에 마무리 스크립트 파일이 있는지 보고, 띄운 프로세스가 시작된 것을 확인한 뒤에 `마무리 시작` 줄을 낸다.
//        스크립트가 없거나 띄우지 못하면(인터프리터가 없다 같은 것) 이유를 stderr 에 내고 머지 큐를 걸지 않고 1 로 끝난다.
//        마무리 없이 머지하면 머지 뒤 정리와 업무 완료가 빠지기 때문이다. 앞 PR 의 마무리는 이미 떠 있으면 그대로 돈다
//        그 PR 의 마무리가 이미 돌고 있으면(마무리 실행권을 쥔 프로세스의 시작 시각과 명령줄이 실행권에 적힌 것과 같으면) 새로 시작하지 않는다.
//        pid 파일은 보지 않는다. 강제로 끝난 마무리의 pid 를 다른 프로세스가 받으면 도는 것으로 읽혀 마무리가 빠진다.
//        시작 시각을 읽지 못하면(ps 실패) 돌고 있는 것으로 본다.
//        돌던 마무리가 아직 머지를 기다리면 다시 돌기 표시(lib/queue/finish-claim.ts)를 남겨 머지 대기 기한을 지금부터 다시 재게 한다.
//        기한이 지나 끝나던 마무리도 그 표시를 보고 한 번 더 기다린다. 머지를 이미 확인한 마무리에는 남기지 않는다. 남기면 끝난 뒤 한 번 더 돈다
//        이 확인은 알리려는 것이고, 겹침은 마무리가 스스로 막는다(lib/queue/finish-claim.ts). 확인과 띄우기 사이에 다른 마무리가 시작했으면 띄운 마무리가 FINISH-RUNNING 으로 끝난다
//        신호를 보낼 권한이 없는 pid(EPERM)도 살아 있는 것으로 본다(lib/process.ts 의 alive).
//        머지 큐가 STOP 으로 멈춘 뒤 남은 PR 만 다시 걸어도 마무리가 겹치지 않는다
//     2. `merge_queue.ts` 를 같은 인자로 돌리고 그 종료 코드로 끝난다.
//        큐가 코드 2 로 시작을 거절하거나 마무리 시작이 실패하면, 이번 호출이 새로 띄운 마무리만 끝낸다. 이미 돌던 마무리는 남긴다.
//        끝낸 마무리의 pid 파일은 지우지 않는다. 죽은 pid 는 돌지 않는 것으로 읽히고, 지우다가 그 사이 시작한 마무리의 pid 파일을 지울 수 있다
//        오래 걸리므로 Bash 도구의 run_in_background 로 건다. 셸의 `&` 나 nohup 은 쓰지 않는다
//        큐에는 ORCH_QUEUE_JOIN_DIR 로 넘김 폴더(<orch 루트>/state/queue-join/<이 pid>/, queue/steps/join.ts)를 주고, 큐가 끝나면 그 폴더를 지운다
//        다른 큐가 돌고 있으면 띄운 큐가 잠금을 기다리는 동안 그 큐에 PR 을 넘긴다(queue/steps/handover.ts). 마무리는 넘겨도 여기서 띄운 하나만 돈다
//     짧은 출력(진입점의 orch queue merge, lib/output.ts)은 `마무리 시작` 줄 대신 `FINISH-STARTED <PR> <로그>`, 이미 돌면 `FINISH-RUNNING <PR> <pid 파일>` 이고,
//        머지 큐에 신호를 넘겨 그 짧은 줄(MERGED, STOP, QUEUE-DONE 같은 것)이 잇는다. 마무리 로그는 지금 출력 그대로다
//
//     표시가 없는 PR 은 마무리가 배포를 확인한 뒤 업무의 마지막 PR 인지 스스로 판정한다(finish-pr.ts 머리 주석의 「마지막 PR 판정」).
//     코디네이터가 PR 마다 마지막인지 정하지 않아도 된다. 판정을 덮어야 할 때만 표시를 붙인다.
//     PR 번호 뒤의 `!` 는 판정 없이 업무의 마지막 PR 로 본다(`finish-pr.ts --complete`). 머지 큐에는 그 PR 마다
//     `--last-of-task <PR>` 를 인자 맨 앞에 넣어 before-merge 입력의 last_of_task 를 true 로 한다. 예: 449! , 446!:'./bin/backup-db.sh orders "pre-446"'
//     PR 번호 뒤의 `~` 는 판정 없이 중간 PR 로 본다(`finish-pr.ts --intermediate`). 업무를 완료하지 않고 지시서를 남기며
//     보드 항목을 done 으로 바꾸지 않는다. --board-item 으로 준 항목은 판정과 상관없이 done 으로 바꾼다.
//     before-merge 의 last_of_task 는 `!` 일 때만 true 다. 판정은 머지와 배포 뒤에야 하기 때문이다.
//     업무 완료는 hooks/after-deploy.ts 가 맡고, 마지막 PR 의 지시서는 코어가 지운다.
//     표시와 `:명령` 은 PR 번호 바로 뒤에 `번호[!|~][:명령]` 순서로 쓴다. `!` 와 `~` 는 함께 쓸 수 없다. 머지 큐에는 표시를 뗀 인자가 넘어간다.
//
// 래퍼 옵션 (merge_queue.ts 에는 넘기지 않는다):
//     --finish-config FILE    finish-pr.ts 의 --config. 없으면 finish-pr.ts 가 orch 작업 폴더의 config.json 을 찾는다
//     --finish-arg ARG        finish-pr.ts 에 더 넘길 인자. 하나씩 준다. 값이 `--` 로 시작하면 `--finish-arg=--run` 처럼 쓴다
//     --run RUN_ID            worker 를 찾을 Orca Run. finish-pr.ts 에 `--run` 을 넘기고, 머지 큐의 정리 단계에도
//                             `--sweep-arg --run --sweep-arg RUN_ID` 를 넘겨 다른 Run 의 worker 터미널을 건너뛰게 한다.
//                             `--finish-arg=--run` 으로만 준 값도 정리 단계에 넘긴다. 마무리 인자와 정리 인자의 Run 은 `--run=값` 꼴도 같게 읽는다. 셋 다 없으면 설정 파일의 finish.run 을 정리 단계에 넘긴다
//                             (마무리는 finish.run 을 스스로 읽는다). 이때 마무리 인자에도 `--run <finish.run>` 을 넘겨 프로세스
//                             명령줄만 보고 Run 을 알게 한다. 정리 인자로만 준 Run 은 마무리 인자에 넘기지 않는다
//                             (마무리가 쓰는 Run 이 바뀌기 때문이다). 그것도 없으면 경고 한 줄을 내고, 정리 인자의
//                             `--close-own-taken-over` 를 빼고 경고 한 줄을 더 낸다. 그 옵션은 --run 없이 부르면 cleanup-sweep 이
//                             사용법 오류로 끝나 머지 뒤 정리가 통째로 빠진다(2026-11-02 queue.sweep_args 에 그 옵션만 둔 저장소)
//     --board-item PR=ID      그 PR 의 마무리가 판정과 상관없이 done 으로 바꿀 보드 항목(`finish-pr.ts --board-id`). PR 마다 준다.
//                             주지 않으면 마무리가 보드 파일에서 찾는다(finish-pr.ts 머리 주석의 「보드 항목」)
//     --finish-log-dir DIR    마무리 출력과 pid 폴더. 기본은 orch 작업 폴더의 queue/(lib/paths.ts 의 queue). handoff-cleanup.ts 가 이 폴더의 끝난 로그를 옮긴다
//     --no-finish             마무리를 걸지 않고 머지 큐만 돌린다
//     --join PID              머지 큐를 새로 걸지 않고, PID 의 merge-with-finish 가 띄운 도는 큐에 PR 하나를 넘긴다(머지 큐 머리 주석의 「넘김」).
//                             상주 루프의 자동 머지가 쓴다. --join-head 와 --run 이 함께 있어야 하고 PR 은 하나다.
//                             0(실행권)과 1(마무리)은 같게 한 뒤 넘김을 쓰고 `JOIN-WAIT <PR> pid <PID>` 를 낸다. 큐가 결과를 적거나
//                             끝날 때까지 기다려 `JOIN-MERGED <PR>`(0), `JOIN-HELD <PR> <이유>`(1), `JOIN-DECLINED <PR> <이유>`(1) 로 끝난다.
//                             넘길 큐가 돌지 않거나(PID 가 죽었거나 넘김 폴더가 없다) 기다리는 동안 끝나면 `JOIN-DECLINED` 다.
//                             띄운 마무리는 머지되지 않아도 남긴다. 다음 큐가 그 마무리를 그대로 쓴다.
//                             확인 간격은 ORCH_JOIN_POLL_MS(기본 5000)다
//     --join-head SHA         --join 으로 넘길 PR 의 판정한 HEAD. 큐는 지금 HEAD 가 다르면 머지하지 않는다
//     래퍼 옵션은 `--옵션 값` 과 `--옵션=값` 을 받는다. 고유 접두로 줄여 쓸 수 없다
//
// merge_queue.ts 옵션은 그대로 쓴다(--repo, --required, --require-up-to-date 같은 것). --repo 는 마무리에도 넘어간다.
// --repo 가 git 작업 트리 안의 디렉터리가 아니면 사용법 오류다(lib/git.ts 의 repoArgProblem). 큐와 마무리 로그 폴더를 만들기 전에 본다.
// 값을 받는 머지 큐 옵션은 core/queue-options.ts 의 목록이다. 그 옵션 바로 뒤의 인자는 숫자여도 PR 번호로 읽지 않는다.
//
// 머지 큐 기본값: --finish-config 파일(없으면 orch 작업 폴더의 config.json)의 `queue` 절을 읽어
// 명령줄에 없는 머지 큐 옵션을 채운다. 키와 옵션의 대응은 core/queue-options.ts 가 소유한다.
// required 는 문자열 목록도 받아 이름마다 `--required-check` 로 넘기고(이름에 쉼표가 있어도 나뉘지 않는다), docs_glob 은 목록을 쉼표로 잇고,
// shared_paths 는 정규식 목록도 받아 `|` 로 잇는다.
// update_docs_on_overlap, require_up_to_date 는 true 면 같은 이름의 옵션을 붙이는 참거짓 값이다.
// unit_groups 는 단위 이름 목록의 목록이고 안쪽 목록마다 `--unit-group a,b` 가 된다.
// shared_groups 는 이름에서 정규식(목록이면 `|` 로 잇는다)으로 가는 객체이고 이름마다 `--shared-group 이름=정규식` 이 된다.
// poll_min_sec, poll_max_sec, ci_expected_sec 는 1 이상의 정수(초)이고 같은 이름의 옵션(`--poll-min-sec` 따위)이 된다.
// sweep_args 는 문자열 목록이고 항목마다 `--sweep-arg` 로 넘어간다. 명령줄에 `--sweep-arg` 가 하나라도 있으면 목록은 쓰지 않는다.
// 명령줄에 준 옵션이 우선한다. 모르는 키가 있으면 사용법 오류다.
// 저장소마다 같은 옵션을 매번 옮겨 적다 빠뜨리는 일을 막는다.
// MERGE_QUEUE, FINISH_PR 환경 변수로 두 명령 경로를 바꾼다. 확장자로 인터프리터를 고른다.
// FINISH_PR 은 lib/proc.ts 의 scriptCommand 다. MERGE_QUEUE 는 옛 명령의 규칙에 `.ts` 를 더한 것이다.
// `.ts` 는 이 프로세스의 node, `.py` 는 python3, 그 밖(옛 merge-queue.sh 같은 것)은 bash 다
//
// 마무리 인자와 hooks.timeouts.after-deploy 를 머지 큐를 걸기 전에 검사한다.
// 마무리는 배포를 기다린 뒤에야 after-deploy 를 내므로, 그때 설정 오류를 알면 머지와 정리가 이미 끝났기 때문이다.
// --no-finish 면 마무리가 없으므로 이 검사는 하지 않는다.
//
// --finish-config 없이 orch 작업 폴더를 옮기기 전인 저장소에서 부르면 옮기는 명령을 알리고 머지 큐를 걸지 않는다(종료 코드 2).
// 옛 설정을 읽지 않으므로 그대로 걸면 머지 전 명령(DB 백업 같은 것)과 필수 체크가 경고 없이 빠진다.
//
// --help, -h: 인자 어디에 있든 도움말만 내고 0 으로 끝난다. 실행권, 마무리, 머지 큐를 걸지 않는다. 옵션의 값 자리(`--run --help`)도 같다.
// 값으로 읽으면 옵션의 뜻을 물은 호출이 그 값으로 머지를 시작한다. 마무리나 정리에 넘길 `--help` 는 `--finish-arg=--help` 처럼 붙여 쓴다.
//
// 종료 코드: merge_queue.ts 의 규칙을 그대로 쓴다. 머지하지 못한 PR 이 하나라도 있으면 0 이 아니다.
//     | 코드 | 끝난 까닭 |
//     | 0    | 모두 머지했거나 이미 MERGED 였다. 도는 큐에 넘긴 PR 을 그 큐가 머지했다(JOIN-MERGED). 도움말 |
//     | 1    | 보류(STOP, QUEUE-HELD), 충돌, 묶음으로 뺀 PR 이 있다. 도는 큐가 넘긴 PR 을 머지하지 못했다(JOIN-HELD, --join 의 JOIN-DECLINED) |
//     | 1    | 마무리를 띄우지 못했거나 실행권을 확인하지 못해(QUEUE-CLAIM-FAIL) 머지 큐를 걸지 않았다 |
//     | 1    | 결과를 정하기 전에 프로세스가 끝났다(endWith) |
//     | 2    | 사용법 오류(설정 파일 오류나 삭제한 옵션 포함)이거나 orch 작업 폴더를 옮기기 전이다 |
//     | 3    | 모두 머지했지만 after-merge 나 after-queue 가 실패했다 |
//     | 4    | 같은 PR 을 다른 머지 큐가 이미 맡아 아무것도 걸지 않았다(QUEUE-DUP) |
//     | 129, 130, 143 | SIGHUP, SIGINT, SIGTERM 으로 끊겼다. 자식 큐에는 늘 SIGTERM 이 가지만 이 명령이 받은 신호로 낸다(queueCode) |
//     - 직접 건 큐가 넘긴 PR 을 도는 큐가 받지 않으면(JOIN-DECLINED) 끝나지 않고 잠금을 기다렸다가 제 큐로 처리한 결과로 끝난다.
//     - 신호를 받고도 큐가 끝까지 돌았으면 그 큐의 코드다.
//     - 띄운 마무리가 머지 뒤에 실패한 것은 이 코드에 들지 않는다. 마무리는 이 명령보다 오래 돌기 때문이다. finish-<PR>.out 의 끝 줄(FINISH-FAIL)로 본다.
//     - 출력을 읽는 쪽이 먼저 닫혀도(`| head -1`) 남은 출력만 버리고 큐를 끝까지 돌려 그 결과로 끝난다(merge_queue.ts 의 outliveReaders).
//     - `| tail` 처럼 이으면 셸은 뒤 명령의 코드를 낸다. 코드를 읽을 때는 잇지 않거나 pipefail 을 켠다.

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { AsyncLocalStorage } from "node:async_hooks"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { closeSync, existsSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import type { Config } from "../lib/config.ts"
import { eventTimeoutSec, handlerFile } from "../lib/coordinator/events.ts"
import { FINISH_OPTIONS } from "../core/finish-options.ts"
import { readKeys } from "../core/config-zone.ts"
import { isFile, real } from "../lib/fs.ts"
import { repoArgProblem } from "../lib/git.ts"
import { makeParent, pathOf, requireMigrated } from "../lib/paths.ts"
import { allowLocalProblem } from "../lib/pr/local-work.ts"
import { askRerun, finishRunning, takeRerun } from "../lib/queue/finish-claim.ts"
import { claimPrs, newToken, refusal, releaseClaim } from "../lib/queue/pr-claim.ts"
import type { Claim } from "../lib/queue/pr-claim.ts"
import { NO_LIMIT_MS, runInherit, scriptCommand, signalCode, stopChildren } from "../lib/proc.ts"
import { alive, signal as sendSignal } from "../lib/process.ts"
import { queueDefaults } from "../lib/queue/queue-defaults.ts"
import { stateFile } from "../lib/state-layout.ts"
import { QUEUE_VALUE_OPTIONS } from "../core/queue-options.ts"
import { renderHelp } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { addNext, MERGE, MERGE_NEXT } from "../lib/help/queue.ts"
import { emit, shortEnv } from "../lib/output.ts"
import type { Rule } from "../lib/output.ts"
import { scriptPath } from "../lib/commands.ts"
import { outliveReaders } from "./merge_queue.ts"
import { joinDir, joinFile, JOIN_DIR_ENV, readJoin, writeJoin } from "./steps/join.ts"
import { DECLINED_BOT_OPTION, runArg } from "./steps/options.ts"

const SCRIPT = fileURLToPath(import.meta.url)
const USAGE_NEXT = "`orch queue merge --help` 로 옵션을 확인한다"
const HELP_FLAGS: readonly string[] = ["--help", "-h"]
const PR_SPEC = /^(\d+)([!~]?)(:.*)?$/s

class Usage extends Error {}

type Wrapper = {
  notMain?: string
  finishConfig: string | null
  finishArg: string[]
  logDir: string | null
  noFinish: boolean
  boardItems: Map<string, string>
  run: string | null
  repo: string
  join: number | null
  joinHead: string | null
}

// mark 는 `!`(마지막), `~`(중간), 없으면 null(마무리가 판정한다)이다
type PrArg = { number: string; mark: "!" | "~" | null; queueArg: string }

// 짧은 출력(진입점의 orch queue merge)의 줄 규칙. 마무리 로그(finish-<PR>.out)는 신호 없이 띄워 지금 출력 그대로다
const SHORT_RULES: Rule[] = [
  [/^마무리 시작: PR (\d+) \(.*\) -> (.*)$/, (m) => `FINISH-STARTED ${m[1]} ${m[2]}`],
  [/^마무리는 이미 돌고 있다: PR (\d+) \((.*)\)$/, (m) => `FINISH-RUNNING ${m[1]} ${m[2]}`],
]

function out(line: string): void {
  emit(addNext(line, MERGE_NEXT), SHORT_RULES)
}

// `번호[!|~][:머지 전 명령]` 을 (번호, 표시, 머지 큐에 넘길 인자) 로 나눈다. PR 인자가 아니면 null 이다
function parseQueueSpec(arg: string): { number: string; mark: PrArg["mark"]; queueArg: string } | null {
  const found = PR_SPEC.exec(arg)
  if (!found) return null
  const mark = found[2] === "!" || found[2] === "~" ? found[2] : null
  return { number: found[1], mark, queueArg: found[1] + (found[3] ?? "") }
}

// `name VALUE` 쌍의 VALUE. 없으면 null 이고, 쌍의 값이 서로 다르면 Usage 다
function pairValue(args: string[], name: string): string | null {
  const values = new Set<string>()
  for (let i = 0; i < args.length - 1; i++) if (args[i] === name) values.add(args[i + 1])
  if (values.size > 1) throw new Usage(`${name} 의 값이 서로 다르다: ${[...values].sort().join(", ")}`)
  return values.size === 1 ? [...values][0] : null
}

// 인자 목록의 Run. 없으면 null 이다. `--run 값` 꼴끼리 값이 다르면 Usage 다.
// `--run=값` 이 섞이면 받는 명령처럼 마지막 값이다(상주 루프의 자동 머지는 queue.sweep_args 의 `--run=값` 뒤에 `--run <큐의 Run>` 을 덧붙인다)
function argsRun(args: string[]): string | null {
  pairValue(args, "--run")
  return runArg(args) ?? null
}

// Run 을 알아야 하는 정리 옵션. Run 없이 넘기면 cleanup-sweep 이 사용법 오류로 끝난다
const RUN_ONLY_SWEEP_ARGS: readonly string[] = ["--close-own-taken-over"]

// 머지 큐의 정리 단계를 Run 으로 한정하는 인자를 더한 머지 큐 인자. 명령줄에 Run 이 없으면 설정의 finish.run(configRun)을 쓴다.
// Run 이 어디에도 없으면 경고를 내고, Run 이 있어야 하는 정리 옵션을 뺀 인자를 돌려준다. 명령줄의 Run 이 서로 다르면 Usage 다
function scopeSweep(wrapper: Wrapper, queue: string[], configRun: string | null): string[] {
  if (queue.includes("--no-sweep")) return queue
  const sweepRun = sweepArgRun(queue)
  const runs = new Set([wrapper.run, argsRun(wrapper.finishArg), sweepRun].filter((v): v is string => Boolean(v)))
  if (runs.size > 1) throw new Usage(`--run 의 값이 서로 다르다: ${[...runs].sort().join(", ")}`)
  const run = runs.size === 1 ? [...runs][0] : configRun
  if (!run) {
    process.stderr.write("경고: 정리 단계가 Run 으로 한정되지 않는다. --run RUN_ID 를 주면 다른 Run 의 worker 터미널을 건너뛴다\n")
    const kept: string[] = []
    const dropped = new Set<string>()
    for (let i = 0; i < queue.length; i++) {
      if (queue[i] === "--sweep-arg" && i + 1 < queue.length && RUN_ONLY_SWEEP_ARGS.includes(queue[i + 1])) {
        dropped.add(queue[i + 1])
        i += 1
      } else {
        kept.push(queue[i])
      }
    }
    for (const name of dropped) process.stderr.write(`경고: Run 을 몰라 정리 단계에서 ${name} 를 뺀다. --run RUN_ID 를 주면 넘긴다\n`)
    return kept
  }
  if (sweepRun === null) return ["--sweep-arg", "--run", "--sweep-arg", run, ...queue]
  return queue
}

// 머지 큐 인자의 정리 인자(--sweep-arg)에 든 Run. 없으면 null 이다
function sweepArgRun(queue: string[]): string | null {
  const sweep: string[] = []
  for (let i = 0; i < queue.length - 1; i++) if (queue[i] === "--sweep-arg") sweep.push(queue[i + 1])
  return argsRun(sweep)
}

// 마무리 인자에 더할 Run. 명령줄 --run 이 먼저고, 마무리 인자와 정리 인자에 Run 이 없을 때만 설정의 finish.run 을 쓴다.
// 그 값은 마무리가 스스로 읽는 값과 같아 동작이 바뀌지 않는다. 정리 인자로만 준 Run 은 넘기지 않는다(머리 주석의 --run)
// `--run=값` 꼴도 Run 이 있는 것으로 본다. 마무리(parseArgs)와 정리는 그 꼴도 읽으므로 놓치면 설정 값이 뒤에 붙어 Run 이 바뀐다
function finishRun(wrapper: Wrapper, queue: string[], configRun: string | null): string | null {
  const sweep: string[] = []
  for (let i = 0; i < queue.length - 1; i++) if (queue[i] === "--sweep-arg") sweep.push(queue[i + 1])
  if (hasRun(wrapper.finishArg)) return null
  if (wrapper.run) return wrapper.run
  return hasRun(sweep) ? null : configRun
}

function hasRun(args: readonly string[]): boolean {
  return args.some((arg, i) => (arg === "--run" && i + 1 < args.length) || arg.startsWith("--run="))
}

// 설정 파일의 finish.run. 없거나 빈 문자열이면 null 이고, 문자열이 아니면 ConfigError 다(키 정의 표의 값 꼴)
function configRun(config: Config): string | null {
  return readKeys(config, "finish", ["run"]).run || null
}

// (래퍼 옵션, 머지 큐 인자 목록, PR 목록). 모르는 래퍼 옵션 값이면 Usage
function splitArgs(argv: string[]): { wrapper: Wrapper; queue: string[]; prs: PrArg[] } {
  const wrapper: Wrapper = { finishConfig: null, finishArg: [], logDir: null, noFinish: false, boardItems: new Map(), run: null, repo: ".", join: null, joinHead: null }
  const queue: string[] = []
  const prs: PrArg[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eq = arg.indexOf("=")
    const name = eq >= 0 ? arg.slice(0, eq) : arg
    if (["--before", "--verify-merged", "--after-merged"].includes(name)) {
      throw new Usage(`${name} 은 orch 5.2.0 에서 삭제했다. hooks/ 의 이벤트 핸들러로 옮긴다`)
    }
    const inline = eq >= 0 ? arg.slice(eq + 1) : null
    // `--옵션=값` 이면 그 값, 아니면 다음 인자. 다음 인자가 없으면 null 이다
    const value = (): string | null => {
      if (inline !== null) return inline
      if (i + 1 < argv.length) return argv[++i]
      return null
    }
    if (name === "--finish-config" || name === "--finish-arg" || name === "--finish-log-dir") {
      const got = value()
      if (got === null) throw new Usage(`${name} 에 값이 없다`)
      if (name === "--finish-arg") wrapper.finishArg.push(got)
      else if (name === "--finish-config") wrapper.finishConfig = got
      else wrapper.logDir = got
    } else if (name === "--not-main") {
      const got = value()
      if (got === null) throw new Usage("--not-main 에 이유가 없다")
      wrapper.notMain = got
    } else if (name === "--join") {
      const got = value()
      if (!got || !/^\d+$/.test(got) || Number(got) < 1) throw new Usage("--join 은 머지 큐를 띄운 merge-with-finish 의 pid 다")
      wrapper.join = Number(got)
    } else if (name === "--join-head") {
      const got = value()
      if (!got || !/^[0-9a-f]{7,40}$/.test(got)) throw new Usage("--join-head 는 커밋 SHA 다")
      wrapper.joinHead = got
    } else if (name === "--run") {
      const got = value()
      if (!got) throw new Usage("--run 에 값이 없다")
      wrapper.run = got
    } else if (name === "--board-item") {
      const got = value() ?? ""
      const sep = got.indexOf("=")
      const number = sep >= 0 ? got.slice(0, sep) : got
      const item = sep >= 0 ? got.slice(sep + 1) : ""
      if (!(/^\d+$/.test(number) && sep >= 0 && item)) throw new Usage("--board-item 은 PR번호=항목id 형식이다")
      wrapper.boardItems.set(number, item)
    } else if (arg === "--no-finish") {
      wrapper.noFinish = true
    } else if (arg === DECLINED_BOT_OPTION || QUEUE_VALUE_OPTIONS.includes(arg)) {
      if (i + 1 >= argv.length) throw new Usage(`${arg} 에 값이 없다`)
      queue.push(arg, argv[i + 1])
      if (arg === "--repo") wrapper.repo = argv[i + 1]
      i += 1
    } else if (arg.startsWith("-")) {
      queue.push(arg)
    } else {
      const spec = parseQueueSpec(arg)
      if (spec === null) throw new Usage(`PR 번호가 아니다: ${arg}`)
      prs.push({ number: spec.number, mark: spec.mark, queueArg: spec.queueArg })
      queue.push(spec.queueArg)
    }
  }
  if (wrapper.join !== null) {
    if (wrapper.joinHead === null) throw new Usage("--join 에는 --join-head 가 있어야 한다")
    if (wrapper.run === null) throw new Usage("--join 에는 --run 이 있어야 한다")
    if (prs.length !== 1) throw new Usage("--join 은 PR 하나만 넘긴다")
    if (queue.includes("--allow-local")) throw new Usage("--join 에는 --allow-local 을 쓸 수 없다")
  } else if (wrapper.joinHead !== null) {
    throw new Usage("--join-head 는 --join 과 함께 쓴다")
  }
  return { wrapper, queue, prs }
}

// 마무리 인자가 잘못됐으면 머지나 마무리를 시작하기 전에 멈춘다.
function validateFinishArgs(wrapper: Wrapper): void {
  try {
    parseArgs({ args: expandArgs(wrapper.finishArg, { ...FINISH_OPTIONS, ...MAIN_GUARD_OPTIONS }), options: { ...FINISH_OPTIONS, ...MAIN_GUARD_OPTIONS }, allowPositionals: true })
  } catch (e) {
    throw new Usage(`--finish-arg: ${(e as Error).message}`)
  }
}

// 머지 큐 실행과 마무리 띄우기를 바꿔 넣는 자리다. 운영 경로는 아래 기본 함수를 쓰고, 테스트가 withLaunch 로 바꾼다
export type Launcher = { runInherit: typeof runInherit; launch: typeof launch; pause: (ms: number) => Promise<void> }
const launchers = new AsyncLocalStorage<Partial<Launcher>>()

export function withLaunch<T>(swap: Partial<Launcher>, action: () => T): T {
  return launchers.run(swap, action)
}

export function launcher(): Launcher {
  const swap = launchers.getStore() ?? {}
  return { runInherit: swap.runInherit ?? runInherit, launch: swap.launch ?? launch, pause: swap.pause ?? sleep }
}

// 새 세션으로 띄워 이 명령이 끝나도 마무리가 이어 돌게 한다. 프로세스가 시작되면 null, 띄우지 못하면 이유다
function launch(cmd: string[], fd: number): Promise<ChildProcess | string> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: ["ignore", fd, fd], detached: true })
    child.once("error", (e) => resolve(`${cmd[0]} 를 실행하지 못했다: ${e.message}`))
    child.once("spawn", () => {
      child.unref()
      resolve(child)
    })
  })
}

// 도는 마무리가 머지 대기 기한을 다시 재게 한다(머리 주석의 1). 머지를 확인한 마무리에는 표시를 남기지 않는다.
// 마무리는 머지 시각을 적은 뒤 표시를 가져간다. 그래서 표시를 쓴 뒤 한 번 더 보고, 그 사이 적혔으면 도로 지운다
function extendFinish(repo: string, pr: string): void {
  const merged = () => stateFile(repo, "merged-at", pr).read(existsSync)
  if (merged()) return
  askRerun(repo, pr)
  if (merged()) takeRerun(repo, pr)
}

// 마무리를 걸었거나 이미 돌고 있으면 true. 띄우지 못하면 이유를 stderr 에 내고 false 다
async function startFinish(wrapper: Wrapper, pr: PrArg, started: StartedFinish[]): Promise<boolean> {
  const repo = real(wrapper.repo)
  const logDir = wrapper.logDir ?? pathOf("queue", repo)
  makeParent(join(logDir, "x"), repo)
  const pidFile = join(logDir, `finish-${pr.number}.pid`)
  if (finishRunning(repo, pr.number)) {
    extendFinish(repo, pr.number)
    // 표시를 보기 전에 끝난 마무리면 아래에서 새로 띄운다. 새 마무리는 시작하면서 표시를 지운다
    if (finishRunning(repo, pr.number)) {
      out(`마무리는 이미 돌고 있다: PR ${pr.number} (${pidFile})`)
      return true
    }
  }
  const script = process.env.FINISH_PR || scriptPath("finish-pr")
  // 인터프리터는 없는 스크립트도 띄운 뒤 실패로 끝나, 띄우기 결과만으로는 알 수 없다
  if (!isFile(script)) {
    process.stderr.write(`merge-with-finish: 마무리를 띄우지 못했다: PR ${pr.number}: 마무리 스크립트가 없다: ${script}. 다음: 플러그인 설치를 확인하고 같은 명령을 다시 건다\n`)
    return false
  }
  const args = [pr.number, "--repo", repo, "--pid-file", pidFile]
  if (wrapper.finishConfig) args.push("--config", wrapper.finishConfig)
  if (pr.mark === "!") args.push("--complete")
  else if (pr.mark === "~") args.push("--intermediate")
  const boardId = wrapper.boardItems.get(pr.number)
  if (boardId) args.push("--board-id", boardId)
  args.push(...wrapper.finishArg)
  const outFile = join(logDir, `finish-${pr.number}.out`)
  const fd = openSync(outFile, "w")
  let launched: ChildProcess | string
  try {
    launched = await launcher().launch(scriptCommand(script, args), fd)
  } finally {
    closeSync(fd)
  }
  if (typeof launched === "string") {
    process.stderr.write(`merge-with-finish: 마무리를 띄우지 못했다: PR ${pr.number}: ${launched}. 다음: 원인을 고친 뒤 같은 명령을 다시 건다\n`)
    return false
  }
  started.push({ child: launched })
  const note = pr.mark === "!" ? "업무의 마지막 PR" : pr.mark === "~" ? "중간 PR" : "마지막 PR 인지는 배포 뒤 판정"
  out(`마무리 시작: PR ${pr.number} (${note}) -> ${outFile}`)
  return true
}

type StartedFinish = { child: ChildProcess }

// 이번 호출이 시작한 자식 핸들로만 끝낸다. 앞서 돌던 다른 큐의 마무리는 건드리지 않는다.
async function stopFinishes(started: StartedFinish[]): Promise<void> {
  await Promise.all(
    started.map(async ({ child }) => {
      const pid = child.pid!
      // 띄울 때 unref 했다. 다시 ref 하지 않으면 끝나기를 기다리는 동안 이벤트 루프가 비어 종료 코드 없이(0) 끝난다
      child.ref()
      if (child.exitCode === null && child.signalCode === null) {
        const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()))
        const signal = (name: NodeJS.Signals) => {
          try {
            sendSignal(-pid, name)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
          }
        }
        signal("SIGTERM")
        await Promise.race([ended, sleep(1000)])
        if (child.exitCode === null && child.signalCode === null) {
          signal("SIGKILL")
          await ended
        }
      }
    }),
  )
}

// MERGE_QUEUE 의 명령줄. 옛 명령은 `.py` 면 python3, 그 밖은 bash 로 띄웠고 여기에 `.ts` 를 더했다(머리 주석)
function queueCommand(script: string, args: string[]): string[] {
  if (extname(script) === ".ts") return [process.execPath, "--disable-warning=ExperimentalWarning", script, ...args]
  if (extname(script) === ".py") return ["python3", script, ...args]
  return ["bash", script, ...args]
}

// 받은 신호. --join 의 대기가 보고 끝내고, 끊긴 큐의 종료 코드를 정한다
let signalled: NodeJS.Signals | null = null

// 머지 큐의 종료 코드로 이 명령의 종료 코드를 정한다. 자식 큐가 신호로 끊겼으면(128 초과) 이 명령이 받은 신호의 코드다
export function queueCode(code: number, signal: NodeJS.Signals | null): number {
  return signal && code > 128 ? signalCode(signal) : code
}

// --join(머리 주석). 도는 큐에 넘김을 쓰고 큐가 결과를 적을 때까지 기다린다
async function joinQueue(wrapper: Wrapper, pr: PrArg): Promise<number> {
  const target = wrapper.join as number
  const dir = joinDir(wrapper.repo, target)
  const file = joinFile(dir, pr.number)
  const declined = (reason: string) => {
    out(`JOIN-DECLINED ${pr.number} ${reason}`)
    return 1
  }
  const gone = () => !alive(target) || !existsSync(dir)
  if (gone()) return declined(`넘길 큐(pid ${target}) 가 돌지 않는다`)
  writeJoin(file, {
    pr: Number(pr.number),
    item: pr.queueArg,
    head: wrapper.joinHead as string,
    run: wrapper.run as string,
    last: pr.mark === "!",
    pid: process.pid,
    at: new Date().toISOString(),
    status: "pending",
  })
  out(`JOIN-WAIT ${pr.number} pid ${target}`)
  const pollMs = Number(process.env.ORCH_JOIN_POLL_MS || 5000)
  for (;;) {
    if (signalled) return signalCode(signalled)
    const entry = readJoin(file)
    if (entry && entry.status === "merged") {
      out(`JOIN-MERGED ${pr.number}`)
      return 0
    }
    if (entry && entry.status === "held") {
      out(`JOIN-HELD ${pr.number} ${entry.reason ?? ""}`.trimEnd())
      return 1
    }
    if (entry && entry.status === "declined") return declined(entry.reason ?? "큐가 받지 않았다")
    if (!entry || gone()) return declined("큐가 끝났다")
    await launcher().pause(pollMs)
  }
}

// 테스트는 withLaunch 로 머지 큐 실행과 마무리 띄우기를 바꿔 같은 프로세스에서 부른다
export async function main(argv: string[]): Promise<number> {
  // 머리 주석의 「--help, -h」. 머지는 되돌릴 수 없어 다른 인자를 읽기 전에 어디에 있든 본다
  if (argv.some((arg) => HELP_FLAGS.includes(arg))) {
    out(renderHelp(MERGE))
    return 0
  }
  let parsed: ReturnType<typeof splitArgs>
  try {
    parsed = splitArgs(argv)
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    process.stderr.write(`merge-with-finish: ${withNext(e.message, USAGE_NEXT)}\n`)
    return 2
  }
  const { wrapper, prs } = parsed
  if (prs.length === 0) {
    out(renderHelp(MERGE))
    return 2
  }
  // 큐와 마무리 로그 폴더를 만들기 전에 본다. 없는 경로면 설정 없이 돌고 폴더를 엉뚱한 곳에 만든다
  const repoProblem = repoArgProblem(wrapper.repo)
  if (repoProblem) {
    process.stderr.write(`merge-with-finish: ${withNext(repoProblem, USAGE_NEXT)}\n`)
    return 2
  }
  if (!wrapper.finishConfig && !requireMigrated(wrapper.repo, "merge-with-finish", "설정 파일을 --finish-config 로 직접 준다")) return 2
  let config: Config
  let queue: string[]
  try {
    config = loadConfig(wrapper.repo, wrapper.finishConfig ? { file: wrapper.finishConfig } : {})
    if (!wrapper.noFinish) {
      validateFinishArgs(wrapper)
      // 마무리는 배포를 기다린 뒤에야 after-deploy 를 낸다. 시간 제한 값이 틀린 것을 머지 큐를 걸기 전에 알린다
      if (handlerFile("after-deploy", wrapper.repo)) eventTimeoutSec("after-deploy", wrapper.repo)
    }
    const lastOfTask = prs.filter((pr) => pr.mark === "!").flatMap((pr) => ["--last-of-task", pr.number])
    const queueArgs = [...queueDefaults(parsed.queue, config), ...parsed.queue]
    queue = [...lastOfTask, ...scopeSweep(wrapper, queueArgs, configRun(config))]
    const runForFinish = finishRun(wrapper, queueArgs, configRun(config))
    if (runForFinish) wrapper.finishArg.push("--run", runForFinish)
  } catch (e) {
    if (!(e instanceof Usage) && !(e instanceof ConfigError)) throw e
    process.stderr.write(`merge-with-finish: ${withNext(e.message, "설정이나 옵션을 고친 뒤 같은 명령을 다시 건다")}\n`)
    return 2
  }
  const mainGuard = guardWrite(wrapper.repo, "queue merge", wrapper.notMain, { prs: prs.map((pr) => pr.number) })
  if (mainGuard.code !== 0) return mainGuard.code
  // 큐에서 거절되기 전에 마무리를 띄우지 않는다
  const localProblem = queue.includes("--allow-local") ? await allowLocalProblem(wrapper.repo) : null
  if (localProblem) {
    process.stderr.write(`merge-with-finish: ${localProblem}\n`)
    return 2
  }
  if (wrapper.notMain !== undefined) {
    wrapper.finishArg.push("--not-main", wrapper.notMain)
    queue.push("--not-main", wrapper.notMain)
  }
  // 머리 주석의 0. 마무리를 띄우기 전에 잡는다. 실행권 없이 띄운 마무리를 거절 뒤에 끝내면 진행 중인 쪽의 마무리를 끝낼 수 있다
  const token = newToken()
  const run = wrapper.run ?? argsRun(wrapper.finishArg)
  const claimed = claimPrs(
    wrapper.repo,
    "queue",
    prs.map((pr) => pr.number),
    { token, note: `queue merge${run ? ` run=${run}` : ""}` },
  )
  if (claimed.kind !== "ok") {
    const refused = refusal(claimed)
    for (const line of refused.lines) out(line)
    return refused.code
  }
  claims = claimed.claims
  const admissionDir = mkdtempSync(join(tmpdir(), "merge-queue-admission-"))
  const accepted = join(admissionDir, "accepted")
  const started: StartedFinish[] = []
  let keepFinishes = false
  // 머지 큐 머리 주석의 「넘김」. 상주 루프가 이 큐에 PR 을 넘기는 폴더다
  const joins = wrapper.join === null ? joinDir(wrapper.repo, process.pid) : null
  try {
    if (!wrapper.noFinish) {
      for (const pr of prs) if (!(await startFinish(wrapper, pr, started))) return 1
    }
    if (wrapper.join !== null) {
      // 넘긴 PR 이 머지되지 않아도 마무리는 남긴다. 다음 큐가 그대로 쓴다
      keepFinishes = true
      return await joinQueue(wrapper, prs[0])
    }
    if (joins) makeParent(join(joins, "x"), wrapper.repo)
    // 코드 2 여도 큐가 이미 시작됐으면 머지된 PR 의 마무리를 남긴다.
    const done = await launcher().runInherit(queueCommand(process.env.MERGE_QUEUE || scriptPath("merge_queue"), queue), {
      timeoutMs: NO_LIMIT_MS,
      env: { ...shortEnv(), MERGE_QUEUE_ACCEPTED_FILE: accepted, ORCH_QUEUE_CLAIM_TOKEN: token, ...(joins ? { [JOIN_DIR_ENV]: joins } : {}) },
    })
    keepFinishes = done.code !== 2 || existsSync(accepted)
    return queueCode(done.code, signalled)
  } finally {
    try {
      if (!keepFinishes) await stopFinishes(started)
    } finally {
      if (joins) rmSync(joins, { recursive: true, force: true })
      rmSync(admissionDir, { recursive: true, force: true })
      for (const claim of claims) releaseClaim(claim)
      claims = []
    }
  }
}

let claims: Claim[] = []

// 자식 머지 큐가 신호를 처리하고(진행 중인 자식을 끊고 잠금을 푼다) 끝날 시간. 그 뒤에도 살아 있으면 KILL 이다
const QUEUE_STOP_GRACE_MS = 10_000

// 자식 머지 큐에 넘기고 runInherit 이 그 종료 코드로 돌아오게 한다. 실행권은 main 의 finally 가 놓는다
function onSignal(signal: NodeJS.Signals): void {
  signalled ??= signal
  void forwardQueueSignal(signal)
}

export function forwardQueueSignal(signal: NodeJS.Signals, stop = stopChildren): Promise<void> {
  return stop(signal, QUEUE_STOP_GRACE_MS)
}

type Ending = { exitCode?: number | string | null; on(event: "exit", listener: (code: number) => void): unknown }

// 결과(work)를 종료 코드로 둔다. 결과를 정하기 전에 프로세스가 0 으로 끝나면 1 로 바꾼다.
// 이벤트 루프가 비어 끝나면 머지하지 않고도 성공으로 보이기 때문이다
export async function endWith(proc: Ending, work: Promise<number>): Promise<void> {
  let ended: number | null = null
  proc.on("exit", (code) => {
    proc.exitCode = ended === null ? code || 1 : ended || code
  })
  try {
    ended = await work
  } catch (e) {
    process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
    ended = 1
  }
  proc.exitCode = ended
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === SCRIPT)) {
  process.on("SIGTERM", onSignal)
  process.on("SIGINT", onSignal)
  process.on("SIGHUP", onSignal)
  outliveReaders()

  void endWith(process, main(process.argv.slice(2)))
}
