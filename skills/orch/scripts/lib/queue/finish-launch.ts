// 머지 뒤 마무리(queue/finish-pr.ts)를 띄우고, 도는 마무리가 머지를 기다리는 기한을 늘린다.
// 래퍼(queue/merge-with-finish.ts)가 머지 큐를 걸 때 띄우고, 묶음을 처리하는 큐(queue/steps/batch*.ts)가 묶음을 바꾸거나 이어받을 때 함께 쓴다.

import { AsyncLocalStorage } from "node:async_hooks"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { closeSync, existsSync, openSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { scriptPath } from "../commands.ts"
import { isFile } from "../fs.ts"
import { runInherit, scriptCommand } from "../proc.ts"
import { stateFile } from "../state-layout.ts"
import { askRerun, finishRunning, takeRerun } from "./finish-claim.ts"
import { liveArgs } from "../folder-paths.ts"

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

export const NO_FINISH_SCRIPT = "마무리 스크립트가 없다"

const PID_FILE = "--pid-file"
export const finishPidFile = (dir: string, pr: string | number): string => join(dir, `finish-${pr}.pid`)
export const finishOutFile = (dir: string, pr: string | number): string => join(dir, `finish-${pr}.out`)

// finish-pr 에 넘길 인자의 앞부분. 묶음 기록에 그대로 적어 두었다가 다시 띄울 때도 쓴다
export const finishBaseArgs = (repo: string, dir: string, pr: string | number): string[] => [String(pr), "--repo", repo, PID_FILE, finishPidFile(dir, pr)]

// 마무리를 띄운다. 띄우지 못하면 이유다. 출력은 로그 파일(finish-<PR>.out)에 쓴다. again 이면 앞 실행의 출력 뒤에 이어 쓴다
export async function launchFinish(args: string[], outFile: string, again = false): Promise<ChildProcess | string> {
  const script = process.env.FINISH_PR || scriptPath("finish-pr")
  // 인터프리터는 없는 스크립트도 띄운 뒤 실패로 끝나, 띄우기 결과만으로는 알 수 없다
  if (!isFile(script)) return `${NO_FINISH_SCRIPT}: ${script}`
  const fd = openSync(outFile, again ? "a" : "w")
  try {
    return await launcher().launch(scriptCommand(script, args), fd)
  } finally {
    closeSync(fd)
  }
}

const mergeSeen = (repo: string, pr: string): boolean => stateFile(repo, "merged-at", pr).read(existsSync)

// 도는 마무리가 머지 대기 기한을 다시 재게 한다. 머지를 확인한 마무리에는 표시를 남기지 않는다.
// 마무리는 머지 시각을 적은 뒤 표시를 가져간다. 그래서 표시를 쓴 뒤 한 번 더 보고, 그 사이 적혔으면 도로 지운다
export function extendFinish(repo: string, pr: string): void {
  if (mergeSeen(repo, pr)) return
  askRerun(repo, pr)
  if (mergeSeen(repo, pr)) takeRerun(repo, pr)
}

// 앞서 띄운 마무리가 머지를 이어 기다리게 한다. 돌고 있으면 기한을 늘리고, 머지를 보지 못한 채 끝났으면 같은 인자로 다시 띄운다. 다시 띄우지 못하면 이유다
// 묶음 기록의 인자는 폴더를 옮기기 전에 적은 것일 수 있다. pid 파일과 --config, --finish-arg 로 받은 경로가 든다
export async function keepFinish(repo: string, pr: string, recorded: string[]): Promise<string | null> {
  const args = liveArgs(recorded, repo)
  if (finishRunning(repo, pr)) {
    extendFinish(repo, pr)
    // 표시를 보기 전에 끝난 마무리면 아래에서 새로 띄운다. 새 마무리는 시작하면서 표시를 지운다
    if (finishRunning(repo, pr)) return null
  }
  if (mergeSeen(repo, pr)) return null
  const pidFile = args[args.indexOf(PID_FILE) + 1]
  if (args.indexOf(PID_FILE) < 0 || !pidFile) return "기록의 마무리 인자에 pid 파일이 없다"
  const launched = await launchFinish(args, finishOutFile(dirname(pidFile), pr), true)
  return typeof launched === "string" ? launched : null
}
