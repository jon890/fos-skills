// 상주 루프와 직접 건 큐가 같은 명령줄 판정을 쓴다.
//   isQueueCommand: 명령줄에 `merge_queue.`, `merge-queue.sh`, `merge-with-finish.` 가 들면 머지 큐다.
//     테스트 프로세스(`--test` 낱말이나 `*.test.ts`, `*.spec.ts` 같은 테스트 파일 경로가 든 명령줄)는 큐가 아니다.
//     `node --test skills/orch/scripts/queue/merge-with-finish.spec.ts` 처럼 테스트 파일 이름에 큐 이름이 들어도 자동 머지를 막지 않게 하려는 것이다.
//   repoQueues: 머신의 프로세스 가운데 그 저장소의 머지 큐만 고른다. 아래 둘 가운데 하나면 그 저장소의 큐다.
//     1. 명령줄의 `--repo <폴더>`(또는 `--repo=<폴더>`)가 절대경로이고 그 주 checkout(lib/git.ts 의 mainCheckout)이 저장소의 주 checkout 과 같다.
//        폴더 이름에 공백이 있으면 뒤 낱말을 이어 붙여 있는 폴더를 찾는다. 다음 `--` 옵션까지 모두 이은 폴더가 있고 PR 번호가 따로 남으면 그것이 먼저다.
//        `app` 과 `app 2` 가 함께 있을 때 짧은 쪽을 고르지 않게 하려는 것이다. 상대경로는 그 프로세스의 작업 폴더를 알 수 없어 이 판정에 쓰지 않는다.
//     2. 그 pid 의 차례 기록(lib/queue/queue-turn.ts)이 저장소의 state/queue-turn/ 에 있다. --repo 없이 저장소 폴더에서 직접 건 머지 큐를 잡는다.
//   둘 다 아니면 다른 저장소의 큐로 본다. --repo 없이 건 래퍼(merge-with-finish)가 자식 머지 큐를 띄우기 전 잠깐은 놓칠 수 있다.
//   그 사이 루프가 큐를 걸어도 머지 큐의 잠금(state/merge-queue.lock)이 앞 큐를 기다리게 하고, 같은 PR 은 실행권(lib/queue/pr-claim.ts 의 QUEUE-DUP)이 막는다.
import { existsSync } from "node:fs"
import { isAbsolute } from "node:path"
import { mainCheckout } from "../git.ts"
import { run } from "../proc.ts"
import { LSOF_ENV } from "../process.ts"
import { readTurns } from "./queue-turn.ts"

export type Proc = { pid: number; ppid?: number; command: string }

const QUEUE_NAMES = ["merge_queue.", "merge-queue.sh", "merge-with-finish."]
// merge-with-finish 의 `번호[!|~][:명령]`
const PR_WORD = /^\d+([!~:]|$)/
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]s(\s|$)/

export function isTestCommand(command: string): boolean {
  return /(^|\s)--test(\s|=|$)/.test(command) || TEST_FILE.test(command)
}

export function isQueueCommand(command: string): boolean {
  return QUEUE_NAMES.some((name) => command.includes(name)) && !isTestCommand(command)
}

// 명령줄의 --repo 값의 주 checkout. 없거나 상대경로이거나 있는 폴더를 찾지 못하면 null 이다
export function repoArgOf(command: string): string | null {
  const words = command.split(/\s+/).filter(Boolean)
  const at = words.findIndex((word) => word === "--repo" || word.startsWith("--repo="))
  if (at < 0) return null
  const rest = words[at] === "--repo" ? words.slice(at + 1) : [words[at].slice("--repo=".length), ...words.slice(at + 1)]
  if (rest.length === 0 || !isAbsolute(rest[0])) return null
  const end = rest.findIndex((word, n) => n > 0 && word.startsWith("--"))
  const whole = end > 1 ? rest.slice(0, end).join(" ") : null
  // 큐에는 PR 번호가 꼭 있다. 다 이으면 번호가 남지 않는 큐는 이은 낱말이 PR 번호다
  const complete = !isQueueCommand(command) || [...words.slice(0, at), ...rest.slice(end)].some((word) => PR_WORD.test(word))
  if (whole !== null && complete && existsSync(whole)) return mainCheckout(whole)
  let candidate = ""
  for (const word of rest) {
    if (candidate && word.startsWith("--")) break
    candidate = candidate ? `${candidate} ${word}` : word
    if (existsSync(candidate)) return mainCheckout(candidate)
  }
  return null
}

// 그 저장소의 머지 큐 프로세스(머리 주석의 repoQueues)
export function repoQueues(list: Proc[], repo: string): Proc[] {
  const queues = list.filter((p) => isQueueCommand(p.command))
  if (queues.length === 0) return []
  const main = mainCheckout(repo)
  const pids = new Set(readTurns(repo, () => true).map((turn) => turn.pid))
  return queues.filter((p) => pids.has(p.pid) || repoArgOf(p.command) === main)
}

// 로캘이 C 면 ps 가 한글 경로를 ? 로 바꿔 내서 repoArgOf 가 폴더를 찾지 못한다. lsof 와 같은 UTF-8 로캘로 부른다.
// COLUMNS 를 내보낸 셸에서는 ps 가 그 너비로 명령줄을 잘라 큐 이름과 --repo 가 빠지므로 지운다
export function processes(parents = false): Proc[] | null {
  const done = run([process.env.PS || "ps", "-Ao", parents ? "pid=,ppid=,command=" : "pid=,command="], { env: { ...LSOF_ENV, COLUMNS: undefined } })
  if (done.code !== 0) return null
  return done.stdout.split("\n").flatMap((line) => {
    if (parents) {
      const parts = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
      return parts ? [{ pid: Number(parts[1]), ppid: Number(parts[2]), command: parts[3] }] : []
    }
    const found = /^\s*(\d+)\s+(.*)$/.exec(line)
    return found ? [{ pid: Number(found[1]), command: found[2] }] : []
  })
}
