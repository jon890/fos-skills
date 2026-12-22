// 사용법: orch queue stop [--pid PID] [--wait SEC] [--repo DIR] [--not-main REASON]
//
// 저장소 큐 잠금(<orch 루트>/state/merge-queue.lock)을 쥔 머지 큐 프로세스에 SIGTERM 을 보내 멈춘다.
// 머지 뒤 단계에서 걸려 잠금을 쥔 채 끝나지 않는 큐(상주 루프와 doctor 의 QUEUE-STUCK, lib/queue/queue-turn.ts 머리 주석의 「멈춘 큐 판정」)를 풀려는 것이다.
// 머지 큐는 SIGTERM 을 받으면 진행 중인 자식을 끊고 합친 사본, 차례 기록, 잠금, 실행권을 정리한 뒤 끝난다(merge_queue.ts 머리 주석의 「신호」).
//
// 쓰기 경계: 다른 Run 의 PR 까지 든 저장소 큐를 끄므로 lib/coordinator/main-guard.ts 의 guardWrite('queue stop') 를 먼저 부른다(ADR-035).
//   메인이 아닌 Run 은 NOT-MAIN 으로 거절한다. 꼭 꺼야 하면 --not-main <이유> 로 우회 기록을 남기고 메인에게 알린다.
//
// 끄기 전 확인(하나라도 어긋나면 신호를 보내지 않는다):
//   1. 잠금 파일에서 pid 를 읽는다. 잠금이 없거나 읽지 못하면 QUEUE-STOP-NONE 이다
//   2. --pid 를 줬으면 잠금의 pid 와 같아야 한다. 알림을 받은 뒤 다른 큐가 잠금을 잡았으면 그 큐를 끄지 않는다
//   3. 그 pid 가 살아 있어야 한다. 죽었으면 QUEUE-STOP-NONE 이다. 남은 잠금은 다음 큐가 회수한다
//   4. 잠금에 적힌 시작 시각과 명령줄(lib/process.ts 의 identity)이 지금 그 pid 의 것과 같아야 한다. PID 만 든 옛 잠금은 이 대조를 건너뛴다
//   5. 명령줄이 머지 큐(`merge_queue.`)이고 테스트 프로세스가 아니어야 한다(lib/queue/queue-process.ts 의 isQueueCommand)
//   6. 이 저장소의 큐여야 한다(lib/queue/queue-process.ts 의 repoQueues: 명령줄의 --repo 가 같은 주 checkout 이거나 이 저장소에 그 pid 의 차례 기록이 있다)
//   7. 이 명령 자신이 아니어야 한다
//
// 신호 뒤: --wait 초(기본 30) 동안 끝나기를 기다린다. 그 3분의 1이 지나도 살아 있으면 큐의 바로 아래 자식에 SIGTERM 을 한 번 보낸다.
//   머지 큐는 짧은 git, gh 호출을 동기로 부르고, 동기 호출이 끝나기 전에는 신호 처리기가 돌지 않는다. 걸린 자식을 끊어야 처리기가 돈다.
//   SIGKILL 은 보내지 않는다. 잠금과 실행권을 정리하지 못한 채 끝나게 된다.
//
// 출력:
//   QUEUE-STOPPED pid <pid> [#<PR> <단계>]      큐가 끝났다
//   QUEUE-STOP-CHILD <pid> <명령줄>             기다리는 사이 SIGTERM 을 보낸 자식
//   QUEUE-STOP-NONE <이유>                      끌 큐가 없다
//   QUEUE-STOP-REFUSED <이유>                   위 확인에 걸려 신호를 보내지 않았다
//   QUEUE-STOP-PENDING pid <pid>: <이유>        신호를 보냈지만 --wait 안에 끝나지 않았다. 큐 로그와 `ps -o pid,ppid,etime,command -p <pid>` 로 본다
// 종료 코드: 0 멈췄거나 끌 큐가 없다, 1 거절, 2 사용법 오류, 3 기다리는 동안 끝나지 않았다

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { join } from "node:path"
import { expandArgs } from "../lib/args.ts"
import { mainCheckout, repoArgProblem } from "../lib/git.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { pathOf } from "../lib/paths.ts"
import { alive, identity } from "../lib/process.ts"
import { queueLockOwner } from "../lib/queue/queue-lock.ts"
import { isQueueCommand, processes, repoQueues } from "../lib/queue/queue-process.ts"
import { readTurns } from "../lib/queue/queue-turn.ts"
import { run } from "../lib/proc.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { addNext, STOP, STOP_NEXT } from "../lib/help/queue.ts"

const USAGE = usageLine(STOP)

function say(line: string): void {
  process.stdout.write(`${addNext(line, STOP_NEXT)}\n`)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// 끝났는지. 부모가 아직 거두지 않은 좀비(ps 상태 Z)도 끝난 것으로 본다. kill(pid, 0) 은 좀비에도 성공한다
function gone(pid: number): boolean {
  if (!alive(pid)) return true
  const done = run([process.env.PS || "ps", "-p", String(pid), "-o", "stat="], { env: { LC_ALL: "C" } })
  return done.code === 0 && done.stdout.trim().startsWith("Z")
}

async function waitExit(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (!gone(pid)) {
    if (Date.now() >= until) return false
    await sleep(200)
  }
  return true
}

// 큐의 바로 아래 자식. ps 를 읽지 못하면 빈 목록이다
function children(pid: number): { pid: number; command: string }[] {
  const done = run([process.env.PS || "ps", "-Ao", "pid=,ppid=,command="], { env: { LC_ALL: "C" } })
  if (done.code !== 0) return []
  return done.stdout.split("\n").flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return found && Number(found[2]) === pid ? [{ pid: Number(found[1]), command: found[3] }] : []
  })
}

export async function main(argv: string[]): Promise<number> {
  const options = {
    pid: { type: "string" },
    wait: { type: "string", default: "30" },
    repo: { type: "string" },
    help: { type: "boolean", short: "h" },
    ...MAIN_GUARD_OPTIONS,
  } as const
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\norch queue stop: ${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    say(renderHelp(STOP))
    return 0
  }
  if (values.pid !== undefined && !/^[1-9]\d*$/.test(values.pid)) {
    process.stderr.write(`${USAGE}\n--pid 는 1 이상의 정수다\n`)
    return 2
  }
  if (!/^\d+$/.test(values.wait as string)) {
    process.stderr.write(`${USAGE}\n--wait 는 0 이상의 정수(초)다\n`)
    return 2
  }
  const given = values.repo ?? process.cwd()
  const problem = repoArgProblem(given)
  if (problem) {
    process.stderr.write(`${USAGE}\n${problem}\n`)
    return 2
  }
  const repo = mainCheckout(given)
  // 머리 주석의 「쓰기 경계」
  const guard = guardWrite(repo, "queue stop", values["not-main"])
  if (guard.code !== 0) return guard.code
  const lock = join(pathOf("state", repo), "merge-queue.lock")

  // 1~7. 머리 주석의 「끄기 전 확인」
  const owner = queueLockOwner(lock)
  if (!owner) {
    say(`QUEUE-STOP-NONE 큐 잠금이 없다: ${lock}`)
    return 0
  }
  const { pid } = owner
  if (values.pid !== undefined && Number(values.pid) !== pid) {
    say(`QUEUE-STOP-REFUSED 잠금을 쥔 pid 는 ${pid} 다. --pid ${values.pid} 와 다르다. 큐가 바뀌었으니 QUEUE-STUCK 을 다시 확인한다`)
    return 1
  }
  if (pid === process.pid) {
    say(`QUEUE-STOP-REFUSED 잠금의 pid ${pid} 가 이 명령이다`)
    return 1
  }
  let now: string | null
  try {
    now = identity(pid)
  } catch (e) {
    say(`QUEUE-STOP-REFUSED pid ${pid} 의 시작 시각과 명령줄을 읽지 못했다: ${(e as Error).message}`)
    return 1
  }
  if (now === null) {
    say(`QUEUE-STOP-NONE 잠금의 pid ${pid} 가 이미 끝났다. 남은 잠금은 다음 큐가 회수한다`)
    return 0
  }
  if (owner.identity !== null && owner.identity !== now) {
    say(`QUEUE-STOP-REFUSED pid ${pid} 의 시작 시각이나 명령줄이 잠금과 다르다. 다른 프로세스가 같은 pid 를 받았다`)
    return 1
  }
  const list = processes()
  if (!list) {
    say("QUEUE-STOP-REFUSED 프로세스 목록을 읽지 못했다")
    return 1
  }
  const proc = list.find((p) => p.pid === pid)
  if (!proc || !proc.command.includes("merge_queue.") || !isQueueCommand(proc.command)) {
    say(`QUEUE-STOP-REFUSED pid ${pid} 는 머지 큐가 아니다: ${(proc?.command ?? "명령줄 없음").slice(0, 160)}`)
    return 1
  }
  if (repoQueues([proc], repo).length === 0) {
    say(`QUEUE-STOP-REFUSED pid ${pid} 는 이 저장소(${repo})의 머지 큐가 아니다`)
    return 1
  }

  const turn = readTurns(repo, (p) => p === pid)[0]
  const what = turn?.pr != null ? ` #${turn.pr} ${turn.phase}` : ""
  try {
    process.kill(pid, "SIGTERM")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") {
      say(`QUEUE-STOPPED pid ${pid}${what}`)
      return 0
    }
    say(`QUEUE-STOP-REFUSED pid ${pid} 에 SIGTERM 을 보내지 못했다: ${(e as Error).message}`)
    return 1
  }
  const total = Number(values.wait) * 1000
  const first = Math.floor(total / 3)
  if (!(await waitExit(pid, first))) {
    // 머리 주석의 「신호 뒤」. 동기 호출로 걸린 자식을 끊어 신호 처리기가 돌게 한다
    for (const child of children(pid)) {
      try {
        process.kill(child.pid, "SIGTERM")
        say(`QUEUE-STOP-CHILD ${child.pid} ${child.command.slice(0, 160)}`)
      } catch {
        // 그사이 끝난 자식이다
      }
    }
    if (!(await waitExit(pid, total - first))) {
      say(`QUEUE-STOP-PENDING pid ${pid}: ${values.wait}초 안에 끝나지 않았다. 큐 로그와 ps -o pid,ppid,etime,command -p ${pid} 로 본다`)
      return 3
    }
  }
  say(`QUEUE-STOPPED pid ${pid}${what}`)
  return 0
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e: unknown) => {
      process.stderr.write(`orch queue stop: ${(e as Error)?.stack ?? String(e)}\n`)
      process.exitCode = 1
    },
  )
}
