// 자식 프로세스 실행의 한 벌이다. orch 명령은 외부 명령을 모두 이 모듈로 부른다.
//
// run 과 runAsync 는 자식의 실패와 띄우지 못한 이유를 예외가 아니라 RunResult 로 낸다. code 는 아래로 정한다.
//   정상 종료        자식의 종료 코드
//   실행 파일 없음   127 (이유는 stderr)
//   시간 초과        124 (timedOut: true)
//   출력 한도 초과   1   (ENOBUFS 와 이유는 stderr)
//   시그널로 죽음    128 + 신호 번호 (SIGKILL 은 137)
//   그 밖의 띄우기 실패  1  (이유는 stderr)
// 아래는 예외로 나온다.
//   withRunDeadline 의 한도가 끝나면 run 과 runAsync 가 RunDeadline 을 던진다.
//   Node 가 받지 않는 인자(NUL 이 든 인자, cwd, 환경 변수와 빈 실행 파일 이름)면 run 은 spawnSync 가 던진 ERR_INVALID_ARG_VALUE 를 그대로 던진다.
//   runAsync 는 이것도 띄우기 실패로 보고 1 을 낸다.
//
// run 은 동기(spawnSync)다. 시간을 넘긴 자식이 TERM 을 무시하면 그 자식이 스스로 끝날 때까지 돌아오지 않는다
// (Node 22.18 실측: 500ms 제한에 4초 넘게 걸렸다). 병렬이 필요하거나 TERM 을 무시할 수 있는 자식은 runAsync 로 부른다.
// runAsync 는 시간을 넘기면 TERM 을 보내고, KILL 유예(기본 10초, ORCH_KILL_GRACE_SEC) 뒤에도 살아 있으면 KILL 을 보낸다.
// runAsync 에 group: true 를 주면 자식을 detached 로 띄워 새 프로세스 그룹을 만든다. 시간 초과와 stopChildren 의 신호가
// 그 그룹 전체(손자 포함)에 간다. 자식이 신호를 받아 손자를 끝내는 중에 죽어도 손자가 남지 않게 하려는 것이다.
// 그룹을 끊었는데(시간 초과, signal, 출력 한도, 이벤트 핸들러의 시간 제한) 자식만 끝나고 손자가 남았으면 결과는 바로 내고, 남은 그룹은 뒤에서 끝낸다(leaveGroup).
// 유예가 지나도 남아 있으면 KILL 을 보낸다. 이 기다림은 프로세스를 붙잡지 않고, 이 프로세스가 먼저 끝나면 그때 KILL 을 보낸다.
// 한계: 이 프로세스가 처리기 없는 신호나 KILL 로 죽거나 execve 로 바뀌면 남은 그룹에 KILL 을 보내지 못한다.
// runAsync 에 signal(AbortSignal)을 주면 abort 될 때 시간 초과와 같게 TERM 뒤 KILL 을 보낸다. 결과는 시그널 종료 코드(TERM 이면 143)이고
// timedOut 은 false 다. 끊은 자식의 파이프는 시간 초과처럼 바로 닫는다. 부르는 쪽이 다른 근거로 기다림을 그만둘 때 쓴다(예: 다른 경로로 답을 먼저 받은 경우).
// runAsync 에 onStart 를 주면 띄운 직후 자식의 pid 로 부르고, 그 일이 끝난 뒤에 stdin 으로 input 을 보낸다. stdin 을 기다리는 자식이 일을 시작하기 전에
// pid 를 적어 두려는 것이다(예: loop/docker-cache-job.ts). onStart 가 던지면 input 을 보내지 않고 stdin 을 닫으며, 이유를 stderr 끝에 붙인다.
// runAsync 는 자식이 끝난 뒤 2초 안에 출력 파이프가 닫히지 않으면(백그라운드 손자가 쥐고 있다) 파이프를 닫고 자식의 종료 코드를 낸다.
// 손자가 그 뒤에 쓴 출력은 버린다. 끝난 자식에는 시간 제한을 적용하지 않으므로 이때 124 가 아니다.
//
// scriptCommand 는 명령끼리 부를 때 확장자로 인터프리터를 고른다. 규칙은 그 함수 위 주석이 소유한다.
//
// routeLaunches 로 등록한 함수는 run 과 runAsync 가 실제 자식을 띄우기 직전에 실행 파일을 바꾸거나, 띄우지 않고 결과를 낸다.
// lib/multi-mac/orca-direct.ts 가 orca 래퍼의 판정을 이 프로세스에서 하려고 쓴다. 주입한 실행 함수(withRun)에는 원래 인자가 그대로 간다.
// 그 함수가 쓴 시간도 자식의 시간 제한에 넣는다. 동기 함수라 runAsync 에서도 판정하는 동안은 이벤트 루프가 멈춘다.
//
// watchFailures 로 등록한 함수는 run 과 runAsync 가 실제로 띄운 자식 가운데 정한 실행 파일이 0 이 아닌 코드로 끝난 것만 본다. 거절 기록(lib/orca-rejected-flags.ts)에 쓴다.
// 등록 자리는 하나라 한 프로세스에서 나중에 등록한 것이 앞의 것을 대신한다.
// 결과를 돌려주기 직전에 부르고, 그 함수가 던지거나 받은 결과를 고쳐도 돌려줄 결과는 그대로다. 시간 제한까지 WATCH_RESERVE_MS 가 남지 않았으면 부르지 않는다.
// 띄우지 않고 끝난 호출, 시간을 넘긴 호출, 주입한 실행 함수가 답한 호출, runInherit 는 보지 않는다.
//
// 테스트는 withRun(run 용)과 withRunAsync(runAsync 용)로 실행 함수를 바꿔 넣는다. 가짜 orca 같은 동기 가짜를 같은 프로세스에서
// 평가해 node 를 새로 띄우지 않게 하려는 것이다. lib 이 runAsync 를 직접 불러도(ownership.ts 의 Orca 조회) 주입을 거친다.
//
// runInherit 는 자식의 stdin, stdout, stderr 를 이 프로세스의 것으로 물려준다. 출력을 모으지 않아 자식이 쓰는 대로 바로 나간다.
// 옛 명령이 subprocess.run 을 캡처 없이 부르던 자리(send-to-worker 의 nudge-worker, launch-worker)에 쓴다.
// 진행 줄이 자식이 끝난 뒤에 몰려 나오면 코디네이터가 그동안 멈춘 것으로 본다.
// 반환은 { code, timedOut } 이고 code 와 시간 제한, TERM 뒤 KILL 은 runAsync 와 같다. 출력 한도는 없다.
// 띄우기 전에 이 프로세스의 stdout 과 stderr 를 비운다. macOS 에서 파이프로 가는 쓰기는 비동기라,
// 비우지 않으면 앞서 쓴 줄이 자식의 출력보다 뒤에 나온다. 테스트는 withRunInherit 로 실행 함수를 바꿔 넣는다.
//
// launchDetached 는 명령을 새 세션(detached)으로 띄우고 띄워지면 바로 pid 를 낸다. 출력은 열어 둔 파일(fd)로 간다. 끝나기를 기다리지 않는다.
// 상주 루프의 자동 머지와 봇 PR 단계가 머지 큐를 틱보다 오래 돌게 띄울 때 쓴다. 테스트는 withDetached 로 띄우는 함수를 바꿔 넣는다.
//
// runGroup 은 새 그룹으로 띄운 명령이 그룹째 끝난 뒤에 돌아오고 결과를 종류로 낸다. 판정은 그 함수 위 주석이 소유한다.
//
// execCommand 는 이 프로세스를 다른 명령으로 바꾼다(execvp). 옛 명령이 os.execvp 로 명령을 이어받던 자리
// (heavy-slot 의 가벼운 검사와 중첩 호출, mem-gate 의 명령)에 쓴다. pid, 신호, 표준 입출력이 그대로 명령에 넘어간다.
// 판정과 함정은 그 함수 위 주석이 소유한다.
//
// 진행 중인 자식: runAsync, runInherit 와 lib/coordinator/events.ts 의 핸들러 실행이 띄운 자식을 끝날 때까지 기억한다(trackChild, cutter).
// 신호를 받은 명령은 끝내기 전에 stopChildren 을 불러 자식을 남기지 않는다. 기억한 자식에 TERM 을 보내고,
// 유예(기본 STOP_GRACE_MS, 2초) 뒤에도 살아 있으면 KILL 을 보낸다. 그룹으로 띄운 자식(핸들러, group 을 준 runAsync)은 그룹 전체에 보낸다.
// 자식도 stopChildren 으로 자기 자식을 끝내는 명령이면, 부르는 쪽은 유예를 STOP_GRACE_MS 보다 길게 준다.
// 같은 유예면 자식이 손자에게 KILL 을 보내기 전에 부르는 쪽의 KILL 이 자식에 닿을 수 있다.
// stopChildren 을 부른 뒤에는 runAsync, runInherit, 핸들러 실행이 새 자식을 띄우지 않고 128 + 받은 신호 번호로 끝난다.
// 유예 동안에도 부른 쪽의 흐름은 이어 돌기 때문이다. 동기 실행(run)은 막지 않는다. 신호 처리기가 기다리는 동안 부른 쪽이
// run 으로 쓰기 호출(머지 같은 것)을 할 수 있으므로, 그 자리는 부르는 쪽이 stopping() 을 보고 막는다.

import "./bundle.ts"
import { AsyncLocalStorage } from "node:async_hooks"
import { spawn, spawnSync } from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { accessSync, closeSync, constants as fsConstants, openSync, readSync, statSync } from "node:fs"
import { constants } from "node:os"
import { delimiter, extname, join } from "node:path"

import { killGraceMs } from "./env.ts"

export type RunResult = { code: number; stdout: string; stderr: string; timedOut: boolean }
export type RunOptions = {
  cwd?: string
  // process.env 위에 덮는다. 값이 undefined 인 키는 자식 환경에서 지운다.
  env?: Record<string, string | undefined>
  input?: string
  timeoutMs?: number
  killSignal?: NodeJS.Signals
  // 출력 한도(바이트, stdout 과 stderr 각각). 테스트가 256MB 를 실제로 만들지 않게 하려고 둔 내부용 칸이다.
  maxBuffer?: number
  // runAsync 만 읽는다. true 면 자식을 새 프로세스 그룹으로 띄운다(머리 주석)
  group?: boolean
  // runAsync 만 읽는다. abort 되면 자식을 끝낸다(머리 주석)
  signal?: AbortSignal
  // runAsync 만 읽는다. 띄운 직후 자식의 pid 로 부르고, 끝난 뒤에 input 을 보낸다(머리 주석)
  onStart?: (pid: number) => void | Promise<void>
}

const DEFAULT_TIMEOUT_MS = 60_000
// spawnSync 의 기본 1MB 를 넘으면 자식이 SIGTERM 으로 죽는다. orca 조회 출력이 수십 MB 까지 간 기록이 있다.
const DEFAULT_MAX_BUFFER = 256 * 1024 * 1024
const PIPE_GRACE_MS = 2_000
export const STOP_GRACE_MS = 2_000
const STOP_POLL_MS = 50
// 옛 명령이 시간 제한을 두지 않던 호출에 준다. setTimeout 이 받는 최댓값(약 24.8일)이고, 넘기면 Node 가 1ms 로 바꾼다
export const NO_LIMIT_MS = 2 ** 31 - 1

// 자식 환경. env 를 process.env 위에 덮고 값이 undefined 인 키는 지운다. env 가 없으면 undefined(물려받기)다
export function childEnv(env: RunOptions["env"]): NodeJS.ProcessEnv | undefined {
  if (!env) return undefined
  const merged: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete merged[key]
    else merged[key] = value
  }
  return merged
}

// 시그널로 죽은 자식의 종료 코드. 셸과 같이 128 + 신호 번호이고, 모르는 신호는 128 이다.
export function signalCode(signal: NodeJS.Signals): number {
  const number = (constants.signals as Record<string, number>)[signal]
  return 128 + (number ?? 0)
}

// 자식을 띄우는 함수. 이름이 With 로 끝나는 함수가 받는다. 운영 코드는 spawn 을 넘기고, 테스트는 가짜 자식을 내는 함수를 넘긴다
export type Start = (file: string, args: string[], options: SpawnOptions) => ChildProcess

// 진행 중인 자식 ---------------------------------------------------------------

// gone 은 띄운 자식이 끝난 뒤 그 그룹이 빈 것을 한 번이라도 봤는지다
type Tracked = { child: ChildProcess; group: boolean; gone?: boolean }
const tracked = new Set<Tracked>()
let stopSignal: NodeJS.Signals | null = null

// 그룹 전체에 신호를 보낸다. 그룹에 남은 프로세스가 없으면(ESRCH) 넘긴다
export function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    // ESRCH: 그룹에 남은 프로세스가 없다.
  }
}

// target 은 pid 이거나, 그룹이면 음수로 바꾼 그룹 번호다. 신호를 보낼 권한이 없어도(EPERM) 있는 것이다.
// pid 의 생존 확인은 lib/process.ts 의 alive 가 갖지만, 그 파일이 이 파일을 import 해 여기서는 부를 수 없다
function exists(target: number): boolean {
  try {
    process.kill(target, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function groupAlive(pid: number): boolean {
  return exists(-pid)
}

// 띄운 자식을 끝날 때까지(close) 기억한다. group 은 detached 로 띄워 자식의 pid 가 그룹 번호인 경우다.
// 띄우지 못한 자식(pid 없음)은 기억할 것이 없다
export function trackChild(child: ChildProcess, group: boolean): Tracked {
  const entry: Tracked = { child, group }
  if (child.pid === undefined) return entry
  tracked.add(entry)
  child.once("close", () => tracked.delete(entry))
  return entry
}

// stopChildren 이 받은 신호. 부르기 전이면 null 이다. 띄우기 전과 쓰기 호출 전에 본다
export function stopping(): NodeJS.Signals | null {
  return stopSignal
}

// 그룹은 우리가 띄운 그룹이 남아 있을 때만 참이다. 운영체제는 그룹에 프로세스가 남아 있는 동안 그 번호를 새 pid 로 쓰지 않는다.
// 그래서 띄운 자식이 끝났는데 그 pid 의 프로세스가 있으면, 우리 그룹은 비었고 다른 프로세스가 번호를 다시 쓴 것이다.
// 한 번 빈 그룹에는 다시 묻지 않는다. 뒤에 같은 번호의 그룹이 보여도 우리 것이 아니다.
// 한계: 두 확인 사이에 그룹이 비고, 번호를 다시 쓴 프로세스가 새 그룹을 만들고 먼저 끝나 그 손자만 남았으면 가리지 못한다
function trackedAlive(entry: Tracked): boolean {
  const pid = entry.child.pid as number
  const running = entry.child.exitCode === null && entry.child.signalCode === null
  if (!entry.group) return running
  if (running) return groupAlive(pid)
  entry.gone ||= !groupAlive(pid) || exists(pid)
  return !entry.gone
}

function signalTracked(entry: Tracked, signal: NodeJS.Signals): void {
  if (!entry.group) entry.child.kill(signal)
  else if (trackedAlive(entry)) killGroup(entry.child.pid as number, signal)
}

// 끊는 중인 그룹(cutter). TERM 을 보낸 때부터 그룹이 비거나 KILL 을 보낼 때까지 둔다. 이 프로세스가 그 전에 끝나면 KILL 을 보낸다
const cutting = new Set<Tracked>()

function killCutting(): void {
  for (const entry of cutting) signalTracked(entry, "SIGKILL")
}

function startCut(entry: Tracked): void {
  if (cutting.size === 0) process.on("exit", killCutting)
  cutting.add(entry)
}

function endCut(entry: Tracked): void {
  if (cutting.delete(entry) && cutting.size === 0) process.off("exit", killCutting)
}

// 결과를 먼저 낸 뒤 남은 그룹을 끝까지 본다. KILL 은 killTimer 가 보낸다. 그룹이 비면 바로 잊어, 다시 쓰인 번호에 신호를 보내지 않는다.
// 그동안 진행 중인 자식으로 두어 stopChildren 의 신호도 받게 한다. 타이머는 이 프로세스가 끝나는 것을 늦추지 않는다
function leaveGroup(entry: Tracked, killTimer: NodeJS.Timeout | undefined): void {
  tracked.add(entry)
  killTimer?.unref()
  const poll = setInterval(() => {
    if (cutting.has(entry) && trackedAlive(entry)) return
    clearInterval(poll)
    clearTimeout(killTimer)
    endCut(entry)
    tracked.delete(entry)
  }, STOP_POLL_MS)
  poll.unref()
}

// 띄운 자식을 기억하고 끊는 한 벌. runAsync 와 lib/coordinator/events.ts 의 핸들러 실행이 함께 쓴다
export type Cutter = {
  // 신호를 한 번 보낸다. 그룹이면 우리 그룹이 남아 있을 때만 그룹 전체에 간다
  send: (signal: NodeJS.Signals) => void
  // TERM 을 보내고 KILL 유예 뒤에도 끝나지 않았으면 KILL 을 보낸다. after 는 유예가 지나 그 처리를 한 뒤에 부른다. 두 번째 호출은 아무것도 하지 않는다
  terminate: (after?: () => void) => void
  // 결과를 낼 때 한 번 부른다. 끊은 그룹이 남았으면 결과를 늦추지 않고 뒤에서 끝낸다(leaveGroup). 이때 terminate 의 after 도 뒤에 돈다
  release: () => void
}

export function cutter(child: ChildProcess, group: boolean): Cutter {
  const entry = trackChild(child, group)
  let killTimer: NodeJS.Timeout | undefined
  let watch: NodeJS.Timeout | undefined
  // 자식이 끝나고도 결과를 내지 않는 동안(그룹을 벗어난 손자가 파이프를 쥔 경우) 그룹이 비는 때를 본다. 비었으면 그 뒤의 신호를 보내지 않는다
  if (group) child.once("exit", () => (watch = setInterval(() => trackedAlive(entry), STOP_POLL_MS)))
  return {
    send: (signal) => signalTracked(entry, signal),
    terminate: (after) => {
      if (killTimer || child.pid === undefined) return
      if (group) startCut(entry)
      signalTracked(entry, "SIGTERM")
      killTimer = setTimeout(() => {
        if (trackedAlive(entry)) signalTracked(entry, "SIGKILL")
        endCut(entry)
        after?.()
      }, killGraceMs())
    },
    release: () => {
      clearInterval(watch)
      if (cutting.has(entry) && trackedAlive(entry)) leaveGroup(entry, killTimer)
      else {
        clearTimeout(killTimer)
        endCut(entry)
      }
    },
  }
}

// 기억한 자식에 TERM 을 보내고 모두 끝나거나 graceMs 가 지나기를 기다린 뒤, 남은 것에 KILL 을 보낸다.
// 이 뒤로는 새 자식을 띄우지 않는다(머리 주석의 「진행 중인 자식」)
export async function stopChildren(signal: NodeJS.Signals, graceMs = STOP_GRACE_MS): Promise<void> {
  stopSignal ??= signal
  const targets = [...tracked]
  for (const entry of targets) signalTracked(entry, "SIGTERM")
  const deadline = Date.now() + graceMs
  while (targets.some(trackedAlive) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS))
  }
  for (const entry of targets) if (trackedAlive(entry)) signalTracked(entry, "SIGKILL")
}

// stopChildren 뒤에 띄우지 않은 자식의 이유. lib/coordinator/events.ts 도 같은 문구를 낸다
export function stoppedReason(argv: string[], signal: NodeJS.Signals): string {
  return `${argv[0]} 를 띄우지 않았다: ${signal} 를 받아 끝내는 중이다`
}

// 띄우지 못한 자식의 결과. 실행 파일이 없으면(ENOENT) 127, 그 밖은 1 이고 이유를 stderr 끝에 붙인다.
// Node 의 spawn 은 ENOENT, EACCES, EMFILE 같은 몇 가지만 error 이벤트로 알리고 E2BIG, ENOTDIR 같은 나머지는 그 자리에서 던진다. 띄우는 함수는 둘 다 받는다
export function spawnFailure(argv: string[], err: NodeJS.ErrnoException, stdout: string, stderr: string): RunResult {
  const reason = `${argv[0]} 를 실행하지 못했다: ${err.code ?? ""} ${err.message}`.trim()
  return { code: err.code === "ENOENT" ? 127 : 1, stdout, stderr: stderr ? `${stderr}\n${reason}` : reason, timedOut: false }
}

// 출력 한도를 넘은 자식의 결과. 1 이고 ENOBUFS 이유를 stderr 끝에 붙인다
export function overflow(stdout: string, stderr: string, maxBuffer: number): RunResult {
  const reason = `ENOBUFS: 출력이 한도 ${maxBuffer} 바이트를 넘어 자식을 끝냈다`
  return { code: 1, stdout, stderr: stderr ? `${stderr}\n${reason}` : reason, timedOut: false }
}

export type Runner = (argv: string[], opts?: RunOptions) => RunResult
export type AsyncRunner = (argv: string[], opts?: RunOptions) => Promise<RunResult>
const runners = new AsyncLocalStorage<Runner>()
const asyncRunners = new AsyncLocalStorage<AsyncRunner>()
const deadlines = new AsyncLocalStorage<number>()
const cwds = new AsyncLocalStorage<string>()

export class RunDeadline extends Error {}

// 여러 읽기 명령이 한 대기 한도를 함께 쓴다. 이미 끝난 한도로 새 자식을 띄우지 않는다.
export function withRunDeadline<T>(deadline: number, action: () => T): T {
  return deadlines.run(deadline, action)
}

// 자식 프로세스로 띄우던 명령을 함수로 부를 때 쓴다. 그 흐름에서 cwd 를 주지 않은 명령은 예전 자식의 작업 폴더에서 돈다.
export function withRunCwd<T>(cwd: string, action: () => T): T {
  return cwds.run(cwd, action)
}

function withCwd<T extends { cwd?: string }>(opts: T): T {
  const cwd = cwds.getStore()
  return cwd === undefined || opts.cwd !== undefined ? opts : { ...opts, cwd }
}

export function runDeadlineLeft(): number | undefined {
  const deadline = deadlines.getStore()
  return deadline === undefined ? undefined : Math.max(0, Math.ceil(deadline - performance.now()))
}

function deadlineTimeout(opts: RunOptions): number | undefined {
  const left = runDeadlineLeft()
  if (left === undefined) return undefined
  if (left <= 0) throw new RunDeadline()
  return left <= (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) ? left : undefined
}

// 주입한 실행 함수는 이 호출에서 시작한 비동기 흐름에만 적용한다.
export function withRun<T>(runner: Runner, action: () => T): T {
  return runners.run(runner, action)
}

// runAsync 용 주입이다. withRun 과 같게 이 호출에서 시작한 비동기 흐름에만 적용한다.
// 주입한 함수 안에서 다시 부른 runAsync 는 주입을 거치지 않고 실제 명령을 띄운다(주입한 함수가 모르는 명령을 넘기는 자리).
// 주입한 함수는 stopChildren 뒤의 정지 확인을 하지 않고, 대기 한도는 결과의 timedOut 으로만 지킨다. 정지 신호와 시간 제한은 실제 실행으로 테스트한다.
export function withRunAsync<T>(runner: AsyncRunner, action: () => T): T {
  return asyncRunners.run(runner, action)
}

export type Detached = { ok: true; pid: number } | { ok: false; error: string }
export type DetachedLauncher = (argv: string[], cwd: string, fd: number) => Promise<Detached>
const detachedLaunchers = new AsyncLocalStorage<DetachedLauncher>()

// launchDetached 용 주입이다. withRun 과 같게 이 호출에서 시작한 비동기 흐름에만 적용한다
export function withDetached<T>(launcher: DetachedLauncher, action: () => T): T {
  return detachedLaunchers.run(launcher, action)
}

export function launchDetached(argv: string[], cwd: string, fd: number): Promise<Detached> {
  const injected = detachedLaunchers.getStore()
  if (injected) return injected(argv, cwd, fd)
  return launchDetachedWith(spawn, argv, cwd, fd)
}

export function launchDetachedWith(start: Start, argv: string[], cwd: string, fd: number): Promise<Detached> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = start(argv[0], argv.slice(1), { cwd, stdio: ["ignore", fd, fd], detached: true })
    } catch (e) {
      resolve({ ok: false, error: (e as Error).message })
      return
    }
    child.once("error", (e) => resolve({ ok: false, error: e.message }))
    child.once("spawn", () => {
      child.unref()
      resolve(child.pid === undefined ? { ok: false, error: "pid 가 없다" } : { ok: true, pid: child.pid })
    })
  })
}

// 지금 흐름의 run 이 부를 실행 함수다. withRun 으로 넣은 것이 없으면 runProcess 다.
// 테스트 실행기가 자기 가짜 위에 바깥 주입을 그대로 이어 쓸 때, 안쪽 withRun 에 들어가기 전에 받아 둔다
export function currentRunner(): Runner {
  return runners.getStore() ?? runProcess
}

export function run(argv: string[], given: RunOptions = {}): RunResult {
  const opts = withCwd(given)
  const timeoutMs = deadlineTimeout(opts)
  const runner = runners.getStore() ?? runProcess
  const result = runner(argv, timeoutMs === undefined ? opts : { ...opts, timeoutMs, killSignal: "SIGKILL" })
  if (timeoutMs !== undefined && result.timedOut) throw new RunDeadline()
  return result
}

// 실제로 띄우기 직전의 판정이다. bin 은 argv[0] 대신 띄울 파일이고 failure 는 그 파일을 띄우지 못했을 때의 결과, done 은 띄우지 않고 낼 결과다.
// null 이면 원래 인자로 띄운다
export type Routed = { bin: string; failure: (err: Error) => RunResult } | { done: RunResult }
export type LaunchRouter = (argv: string[], opts: RunOptions) => Routed | null
let launchRouter: LaunchRouter | null = null

export function routeLaunches(router: LaunchRouter): void {
  launchRouter = router
}

// bin 은 볼 실행 파일이고 seen 의 args 는 실행 파일을 뺀 인자다. seen 은 동기로 짧게 끝나야 한다
export type FailureWatcher = { bin: () => string; seen: (args: string[], result: RunResult) => void }
const WATCH_RESERVE_MS = 100
let failureWatcher: FailureWatcher | null = null

export function watchFailures(watcher: FailureWatcher | null): void {
  failureWatcher = watcher
}

// deadline 은 이 호출의 시간 제한이 끝나는 performance.now() 값이다. 받은 결과를 그대로 돌려준다
export function reportFailure(argv: string[], result: RunResult, deadline: number): RunResult {
  if (result.code === 0 || result.timedOut || !failureWatcher || deadline - performance.now() < WATCH_RESERVE_MS) return result
  try {
    if (argv[0] === failureWatcher.bin()) failureWatcher.seen(argv.slice(1), { ...result })
  } catch {
    // 보는 쪽의 오류로 원래 호출을 실패로 만들지 않는다
  }
  return result
}

type LaunchFailure = (err: NodeJS.ErrnoException, stdout: string, stderr: string) => RunResult
export type Launch = { done: RunResult } | { argv: string[]; timeoutMs: number; failure: LaunchFailure }

// 띄울 인자와 남은 시간. 프로세스를 띄우지 않으므로 테스트는 이 함수로 무엇을 띄울지 본다
export function planLaunch(argv: string[], opts: RunOptions = {}): Launch {
  const limit = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const started = performance.now()
  // 판정 안의 명령은 이 흐름의 한도와 작업 폴더를 물려받지 않는다. 래퍼 프로세스 안에서 돌던 것과 같다
  const routed = launchRouter && deadlines.exit(() => cwds.exit(() => launchRouter?.(argv, opts)))
  if (!routed) return { argv, timeoutMs: limit, failure: (err, stdout, stderr) => spawnFailure(argv, err, stdout, stderr) }
  if ("done" in routed) return routed
  const timeoutMs = Math.ceil(limit - (performance.now() - started))
  if (timeoutMs <= 0) return { done: { code: 124, stdout: "", stderr: "", timedOut: true } }
  return { argv: [routed.bin, ...argv.slice(1)], timeoutMs, failure: routed.failure }
}

// 주입한 함수가 실제 명령으로 넘길 때 다시 자기 자신을 부르지 않는 실행 경계다.
export function runProcess(argv: string[], opts: RunOptions = {}): RunResult {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER
  const launch = planLaunch(argv, opts)
  if ("done" in launch) return launch.done
  const deadline = performance.now() + launch.timeoutMs
  const done = spawnSync(launch.argv[0], launch.argv.slice(1), {
    cwd: opts.cwd,
    env: childEnv(opts.env),
    input: opts.input,
    timeout: launch.timeoutMs,
    killSignal: opts.killSignal ?? "SIGTERM",
    maxBuffer,
    encoding: "utf8",
  })
  return reportFailure(argv, syncResult(argv, done, maxBuffer, launch.failure), deadline)
}

export type SyncDone = { status: number | null; signal: NodeJS.Signals | null; error?: Error; stdout?: string | null; stderr?: string | null }

// spawnSync 의 결과를 RunResult 로 읽는다(머리 주석의 code 표).
// 판정 순서: error.code 를 signal 보다 먼저 본다. spawnSync 는 ETIMEDOUT 과 ENOBUFS 에서도 signal: SIGTERM 을 함께 내므로
// signal 을 먼저 보면 124 와 1 이 143 으로 바뀐다(Node 22.18 실측).
// 자식이 stdin 을 읽기 전에 끝나면 EPIPE 가 붙지만 status 는 채워진다. 결과는 종료 코드로 판정하므로 무시한다(runAsync 와 같다).
export function syncResult(argv: string[], done: SyncDone, maxBuffer: number, failure: LaunchFailure = (err, stdout, stderr) => spawnFailure(argv, err, stdout, stderr)): RunResult {
  const stdout = done.stdout ?? ""
  const stderr = done.stderr ?? ""
  const err = done.error as NodeJS.ErrnoException | undefined
  if (err && err.code !== "EPIPE") {
    if (err.code === "ETIMEDOUT") return { code: 124, stdout, stderr, timedOut: true }
    if (err.code === "ENOBUFS") return overflow(stdout, stderr, maxBuffer)
    return failure(err, stdout, stderr)
  }
  if (done.signal) return { code: signalCode(done.signal), stdout, stderr, timedOut: false }
  return { code: done.status ?? 1, stdout, stderr, timedOut: false }
}

type Ended = { status: number | null; signal: NodeJS.Signals | null }

// runAsync 의 자식 파이프가 닫혔을 때의 결과. 시간 초과면 124, 한도 초과면 1 이다. 자식이 먼저 끝났으면(exit) 손자가 파이프를 쥐어
// 늦게 닫혀도 그 종료로 판정하고(끝난 자식은 124 가 아니다), 아니면 close 의 종료다. 신호면 128 + 신호 번호, 코드가 없으면 1 이다
export function asyncResult(state: { timedOut: boolean; overflowed: boolean; exited: Ended | null; closed: Ended; stdout: string; stderr: string; maxBuffer: number }): RunResult {
  const { stdout, stderr } = state
  if (state.timedOut) return { code: 124, stdout, stderr, timedOut: true }
  if (state.overflowed) return overflow(stdout, stderr, state.maxBuffer)
  const end = state.exited ?? state.closed
  if (end.signal) return { code: signalCode(end.signal), stdout, stderr, timedOut: false }
  return { code: end.status ?? 1, stdout, stderr, timedOut: false }
}

export async function runAsync(argv: string[], given: RunOptions = {}): Promise<RunResult> {
  const opts = withCwd(given)
  const timeoutMs = deadlineTimeout(opts)
  const next = timeoutMs === undefined ? opts : { ...opts, timeoutMs, group: true }
  const injected = asyncRunners.getStore()
  const result = injected ? await asyncRunners.exit(() => injected(argv, next)) : await runAsyncWith(spawn, argv, next, timeoutMs !== undefined)
  if (timeoutMs !== undefined && result.timedOut) throw new RunDeadline()
  return result
}

export function runAsyncWith(start: Start, argv: string[], opts: RunOptions, stopAtDeadline: boolean): Promise<RunResult> {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER
  if (stopSignal) return Promise.resolve({ code: signalCode(stopSignal), stdout: "", stderr: stoppedReason(argv, stopSignal), timedOut: false })
  const launch = planLaunch(argv, opts)
  if ("done" in launch) return Promise.resolve(launch.done)
  const deadline = performance.now() + launch.timeoutMs
  return new Promise((resolve) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    const size = { out: 0, err: 0 }
    let timedOut = false
    let overflowed = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let pipeTimer: NodeJS.Timeout | undefined

    const text = () => ({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") })
    const finish = (result: RunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(pipeTimer)
      cut.release()
      opts.signal?.removeEventListener("abort", terminate)
      resolve(reportFailure(argv, result, deadline))
    }

    const group = opts.group ?? false
    let child: ChildProcess
    try {
      child = start(launch.argv[0], launch.argv.slice(1), { cwd: opts.cwd, env: childEnv(opts.env), stdio: ["pipe", "pipe", "pipe"], detached: group })
    } catch (e) {
      resolve(reportFailure(argv, launch.failure(e as NodeJS.ErrnoException, "", ""), deadline))
      return
    }
    const cut = cutter(child, group)
    const terminate = () => cut.terminate()
    const collect = (chunks: Buffer[], key: "out" | "err") => (chunk: Buffer) => {
      if (overflowed) return
      size[key] += chunk.length
      if (size[key] > maxBuffer) {
        overflowed = true
        terminate()
        return
      }
      chunks.push(chunk)
    }

    child.on("error", (e: NodeJS.ErrnoException) => {
      // 띄우지 못한 경우만 여기서 끝낸다. 띄운 뒤의 오류(kill 실패 등)는 close 에서 판정한다.
      if (child.pid === undefined) {
        const { stdout, stderr } = text()
        finish(launch.failure(e, stdout, stderr))
      }
    })
    // 파일을 더 열 수 없으면(EMFILE, ENFILE) spawn 은 던지지 않고 파이프가 없는 자식을 돌려준 뒤 error 를 낸다. 띄우지 못한 자식의 파이프는 건드리지 않는다
    if (child.pid === undefined) return

    child.stdout!.on("data", collect(out, "out"))
    child.stderr!.on("data", collect(err, "err"))
    // 자식이 stdin 을 읽기 전에 끝나면 EPIPE 가 난다. 결과는 종료 코드로 판정하므로 무시한다.
    child.stdin!.on("error", () => {})
    const { onStart } = opts
    const pid = child.pid
    if (onStart) {
      new Promise<void>((ready) => ready(onStart(pid))).then(
        () => child.stdin!.end(opts.input ?? ""),
        (e: unknown) => {
          err.push(Buffer.from(`${(e as Error)?.message ?? String(e)}\n`))
          child.stdin!.end()
        },
      )
    } else child.stdin!.end(opts.input ?? "")

    // 자식이 끝났는데 손자가 출력 파이프를 쥐고 있으면 close 가 오지 않는다. 시간 초과나 한도 초과로 끝낸 경우에는 바로,
    // 스스로 끝난 경우에는 PIPE_GRACE_MS 뒤에 파이프를 닫아 close 를 부른다. 바로 닫지 않는 것은 파이프에 남은 출력을 받기 위해서다.
    // 끝난 자식에 시간 제한 타이머가 뒤늦게 돌아 124 를 내지 않게 여기서 지운다.
    let exited: Ended | null = null
    const closePipes = () => {
      child.stdout!.destroy()
      child.stderr!.destroy()
    }
    child.on("exit", (status: number | null, signal: NodeJS.Signals | null) => {
      exited = { status, signal }
      clearTimeout(timer)
      if (timedOut || overflowed || opts.signal?.aborted) closePipes()
      else pipeTimer = setTimeout(closePipes, PIPE_GRACE_MS)
    })
    child.on("close", (status: number | null, signal: NodeJS.Signals | null) => finish(asyncResult({ timedOut, overflowed, exited, closed: { status, signal }, ...text(), maxBuffer })))

    timer = setTimeout(() => {
      timedOut = true
      if (stopAtDeadline) cut.send("SIGKILL")
      else terminate()
    }, launch.timeoutMs)
    if (opts.signal?.aborted) terminate()
    else opts.signal?.addEventListener("abort", terminate, { once: true })
  })
}

// runGroup 의 결과 종류. exit 는 셸이 스스로 끝난 것이고, 나머지는 끝내지 못했거나 이 함수가 끝낸 것이다
export type GroupOutcome = { kind: "exit"; code: number } | { kind: "timeout" | "overflow" | "spawn" | "orphan"; reason: string }
export type GroupResult = { outcome: GroupOutcome; stdout: string; stderr: string }
export type GroupOptions = Pick<RunOptions, "cwd" | "env" | "maxBuffer"> & { timeoutMs: number }

const GROUP_POLL_MS = 50

// 그룹이 다 끝난 뒤의 결과 종류. 끊은 까닭(stop)이 있으면 그것이고, 셸이 스스로 끝났으면 그 종료 코드(신호면 128 + 신호 번호)다.
// 그룹이 남았을 때의 orphan 은 셸의 끝을 기다리지 않고 runGroup 이 먼저 낸다
export function groupOutcome(stop: "timeout" | "overflow" | null, end: Ended, timeoutMs: number, maxBuffer: number): GroupOutcome {
  if (stop === "timeout") return { kind: "timeout", reason: `${Math.round(timeoutMs / 1000)}초 안에 끝나지 않아 끊었다` }
  if (stop === "overflow") return { kind: "overflow", reason: `출력이 한도 ${maxBuffer} 바이트를 넘어 끊었다` }
  return { kind: "exit", code: end.signal ? signalCode(end.signal) : (end.status ?? 1) }
}

// ps -A -o pgid=,stat= 의 출력에서 그룹 pgid 에 좀비(stat 이 Z 로 시작)가 아닌 프로세스가 있는지 본다.
// 고아를 거두지 않는 PID 1 아래(일부 Linux 컨테이너)에서는 끝낸 손자가 좀비로 남아 kill(-pgid, 0) 이 계속 성공한다
export function liveInGroup(psOutput: string, pgid: number): boolean {
  return psOutput.split("\n").some((line) => {
    const [group, stat] = line.trim().split(/\s+/)
    return Number(group) === pgid && !!stat && !stat.startsWith("Z")
  })
}

// 그룹에 실행 중인 프로세스가 남았는지. ps 를 읽지 못하면 kill(-pgid, 0) 의 판정을 그대로 쓴다
export function groupLive(pid: number): boolean {
  if (!groupAlive(pid)) return false
  const ps = spawnSync("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8", timeout: 5_000 })
  if (ps.status !== 0 || typeof ps.stdout !== "string") return true
  return liveInGroup(ps.stdout, pid)
}

async function waitGroupGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (groupLive(pid)) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS))
  }
  return true
}

// 새 프로세스 그룹으로 띄우고 그룹이 모두 끝난 뒤에 돌아온다. 사건 대기(lib/advance/wait-events.ts)가 쓴다.
// runAsync 와 다른 점: 셸이 끝나도 그룹에 남은 프로세스(TERM 을 무시한 손자, 백그라운드 손자)를 끝낸 뒤 돌아오고,
// 시간 초과와 출력 한도 초과를 종료 코드가 아니라 결과 종류로 돌려준다. runAsync 는 출력 초과를 1 로 내 「아직」 과 구분되지 않는다.
// 끝내기: 그룹에 TERM, killGraceMs 뒤 KILL, 다시 killGraceMs 까지 그룹이 사라지기를 기다린다. 그래도 남으면 orphan 이다.
// 좀비만 남은 그룹은 사라진 것으로 본다(liveInGroup).
// 셸이 스스로 끝났는데 그룹에 남은 것이 있으면 같은 순서로 끝내고, 끝냈으면 셸의 종료 코드로 exit 를 낸다.
export async function runGroup(argv: string[], opts: GroupOptions): Promise<GroupResult> {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER
  if (stopSignal) return { outcome: { kind: "spawn", reason: stoppedReason(argv, stopSignal) }, stdout: "", stderr: "" }
  const out: Buffer[] = []
  const err: Buffer[] = []
  const size = { out: 0, err: 0 }
  let stop: "timeout" | "overflow" | null = null
  let child: ChildProcess
  try {
    child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, env: childEnv(opts.env), stdio: ["ignore", "pipe", "pipe"], detached: true })
  } catch (e) {
    return { outcome: { kind: "spawn", reason: (e as Error).message }, stdout: "", stderr: "" }
  }
  const text = () => ({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") })
  const spawned = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
    child.once("spawn", () => resolve(null))
    child.once("error", (e: NodeJS.ErrnoException) => resolve(child.pid === undefined ? e : null))
  })
  if (spawned) return { outcome: { kind: "spawn", reason: spawnFailure(argv, spawned, "", "").stderr }, ...text() }
  const pid = child.pid as number
  // 셸이 끝나도(close) 그룹 정리가 끝날 때까지 진행 중인 자식으로 둔다. 그사이 stopChildren 이 불려도 남은 손자에 신호가 간다
  const entry: Tracked = { child, group: true }
  tracked.add(entry)
  try {
    let stopNow: () => void = () => {}
    const stopped = new Promise<void>((resolve) => {
      stopNow = resolve
    })
    const collect = (chunks: Buffer[], key: "out" | "err") => (chunk: Buffer) => {
      if (stop) return
      size[key] += chunk.length
      if (size[key] > maxBuffer) {
        stop = "overflow"
        stopNow()
        return
      }
      chunks.push(chunk)
    }
    child.stdout!.on("data", collect(out, "out"))
    child.stderr!.on("data", collect(err, "err"))
    const exited = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (status, signal) => resolve({ status, signal }))
    })
    const timer = setTimeout(() => {
      stop ??= "timeout"
      stopNow()
    }, opts.timeoutMs)
    const first = await Promise.race([exited.then((end) => ({ end })), stopped.then(() => null)])
    clearTimeout(timer)
    // 셸이 스스로 끝났어도 그룹에 남은 것이 있으면 끝낸다. 끝내는 동안 쓴 출력은 버리지 않고 받는다
    let gone = !groupLive(pid)
    if (!gone) {
      killGroup(pid, "SIGTERM")
      gone = await waitGroupGone(pid, killGraceMs())
      if (!gone) {
        killGroup(pid, "SIGKILL")
        gone = await waitGroupGone(pid, killGraceMs())
      }
    }
    child.stdout!.destroy()
    child.stderr!.destroy()
    const result = text()
    // 남은 그룹에 셸이 있으면 exit 가 오지 않으므로 기다리지 않는다
    if (!gone) return { outcome: { kind: "orphan", reason: `그룹 ${pid} 에 KILL 뒤에도 프로세스가 남았다` }, ...result }
    const end = first?.end ?? (await exited)
    return { outcome: groupOutcome(stop, end, opts.timeoutMs, maxBuffer), ...result }
  } finally {
    tracked.delete(entry)
  }
}

// runInherit 의 자식이 끝났을 때의 종료 코드. 시간 초과면 124, 신호면 128 + 신호 번호, 코드가 없으면 1 이다
export function inheritCode(timedOut: boolean, end: Ended): number {
  if (timedOut) return 124
  if (end.signal) return signalCode(end.signal)
  return end.status ?? 1
}

function flush(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    stream.write("", () => resolve())
  })
}

export type InheritRunner = (argv: string[], opts: Omit<RunOptions, "input" | "maxBuffer">) => Promise<{ code: number; timedOut: boolean }>
const inheritRunners = new AsyncLocalStorage<InheritRunner>()

// runInherit 용 주입이다. withRun 과 같게 이 호출에서 시작한 비동기 흐름에만 적용한다.
// 주입한 함수는 자식이 쓸 출력을 이 프로세스의 stdout, stderr 에 직접 쓴다. 정지 확인(stopChildren 뒤)은 주입 전에 그대로 한다
export function withRunInherit<T>(runner: InheritRunner, action: () => T): T {
  return inheritRunners.run(runner, action)
}

export async function runInherit(argv: string[], opts: Omit<RunOptions, "input" | "maxBuffer"> = {}): Promise<{ code: number; timedOut: boolean }> {
  await Promise.all([flush(process.stdout), flush(process.stderr)])
  if (stopSignal) {
    process.stderr.write(`${stoppedReason(argv, stopSignal)}\n`)
    return { code: signalCode(stopSignal), timedOut: false }
  }
  const injected = inheritRunners.getStore()
  if (injected) return injected(argv, opts)
  return runInheritWith(spawn, argv, opts)
}

export function runInheritWith(start: Start, argv: string[], opts: Omit<RunOptions, "input" | "maxBuffer">): Promise<{ code: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    let timedOut = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined
    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      resolve({ code, timedOut })
    }
    const failed = (e: NodeJS.ErrnoException) => {
      const { code, stderr } = spawnFailure(argv, e, "", "")
      process.stderr.write(`${stderr}\n`)
      finish(code)
    }
    let child: ChildProcess
    try {
      child = start(argv[0], argv.slice(1), { cwd: opts.cwd, env: childEnv(opts.env), stdio: "inherit" })
    } catch (e) {
      failed(e as NodeJS.ErrnoException)
      return
    }
    trackChild(child, false)
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (child.pid === undefined) failed(e)
    })
    // 파이프가 없어 손자가 출력을 쥐어도 기다릴 것이 없다. 자식이 끝나면 바로 판정한다
    child.on("exit", (status: number | null, signal: NodeJS.Signals | null) => finish(inheritCode(timedOut, { status, signal })))
    timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }, killGraceMs())
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  })
}

// 명령끼리 서로 부를 때 쓴다. 확장자로 인터프리터를 고른다.
//     .ts    이 프로세스의 node(process.execPath). PATH 의 node 가 24 보다 낮아도 지금 도는 node 로 띄운다
//     .sh    bash
//     .zsh   zsh
//     그 밖  python3. `.py` 와 확장자 없는 파일, 모르는 확장자가 모두 여기다.
//            옛 Python 명령의 script_command 가 .sh 와 .zsh 가 아니면 모두 Python 으로 띄웠다.
//            SPEC_LINE, MAKE_WORKTREE, NUDGE_WORKER, LAUNCH_WORKER 로 바꾼 도구를 옛 명령과 같게 실행하려는 것이다
export function scriptCommand(script: string, args: string[]): string[] {
  switch (extname(script)) {
    case ".ts":
      return [process.execPath, "--disable-warning=ExperimentalWarning", script, ...args]
    case ".sh":
      return ["bash", script, ...args]
    case ".zsh":
      return ["zsh", script, ...args]
    default:
      return ["python3", script, ...args]
  }
}

// execve 가 받는 실행 파일 형식의 앞 4바이트(big-endian). Mach-O 32/64비트와 그 반대 바이트 순서, fat(universal), ELF 다
const EXEC_MAGIC = [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0x7f454c46]

// 앞 바이트가 `#!` 이거나 EXEC_MAGIC 이면 true. `#!` 없는 셸 스크립트처럼 execve 가 ENOEXEC 로 거절할 파일은 false 다.
// 파일을 읽지 못하면 true 다. 읽기 권한 없이 실행 권한만 있는 바이너리는 execve 가 실행한다.
function execFormat(path: string): boolean {
  const head = Buffer.alloc(4)
  let size: number
  try {
    const fd = openSync(path, "r")
    try {
      size = readSync(fd, head, 0, 4, 0)
    } finally {
      closeSync(fd)
    }
  } catch {
    return true
  }
  if (size >= 2 && head[0] === 0x23 && head[1] === 0x21) return true
  return size === 4 && EXEC_MAGIC.includes(head.readUInt32BE(0))
}

// argv[0] 을 옛 명령의 os.execvp 처럼 찾는다. `/` 가 있으면 그 경로만, 없으면 PATH 의 폴더를 앞에서부터 본다(빈 칸은 현재 폴더).
// 실행할 수 없거나 형식이 틀린 파일은 건너뛰고 다음 폴더를 본다. 쓸 것이 없으면 처음 만난 실패로 판정한다.
//     126  실행할 수 없는 파일(실행 권한이 없거나 파일이 아니다)
//     1    형식이 틀린 파일(os.execvp 의 OSError ENOEXEC 를 옛 명령이 1 로 끝냈다)
//     127  아무것도 없다
export function findExecutable(name: string): { path: string } | { code: 1 | 126 | 127 } {
  // PATH 가 없을 때 execvp 가 쓰는 기본값이다
  const dirs = name.includes("/") ? [""] : (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)
  let failed: 1 | 126 | undefined
  for (const dir of dirs) {
    const candidate = name.includes("/") ? name : join(dir || ".", name)
    let stat
    try {
      stat = statSync(candidate)
    } catch {
      continue
    }
    try {
      if (!stat.isFile()) throw new Error("not a file")
      accessSync(candidate, fsConstants.X_OK)
    } catch {
      failed ??= 126
      continue
    }
    if (execFormat(candidate)) return { path: candidate }
    failed ??= 1
  }
  return { code: failed ?? 127 }
}

// 이 프로세스를 argv 의 명령으로 바꾼다. 바꾸면 돌아오지 않는다. 돌아오면 바꾸지 못한 것이고 종료 코드를 낸다.
//     127  명령이 없다. stderr 에 `<label>: command not found: <명령>`
//     126  실행할 수 없다. stderr 에 `<label>: command is not executable: <명령>`
//     1    실행 파일 형식이 아니다(`#!` 없는 스크립트 같은 것). stderr 에 `<label>: exec format error: <명령>`
// 실행 파일은 먼저 찾아 확인한 뒤 넘긴다. process.execve 는 실패하면 예외를 던지지 않고 프로세스를 abort(종료 코드 134)한다
// (Node 24.15 실측: 없는 경로에 ENOENT 와 네이티브 스택을 내고 죽었다). PATH 도 찾지 않으므로 경로를 풀어 넘긴다.
// 넘기기 전에 쓴 출력은 동기로 써야 한다. 파이프로 가는 비동기 쓰기는 exec 와 함께 사라진다.
export function execCommand(argv: string[], label: string): number {
  const found = findExecutable(argv[0])
  if ("code" in found) {
    const reason = { 1: "exec format error", 126: "command is not executable", 127: "command not found" }[found.code]
    process.stderr.write(`${label}: ${reason}: ${argv[0]}\n`)
    return found.code
  }
  process.execve!(found.path, argv, process.env as Record<string, string>)
  return 1
}
