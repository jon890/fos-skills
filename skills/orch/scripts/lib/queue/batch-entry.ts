// `orch queue merge --batch` 를 받기 전에 보는 것. 래퍼(queue/merge-with-finish.ts)는 마무리를 띄우기 전에, 머지 큐(queue/merge_queue.ts)는 시작하기 전에 함께 쓴다.
// 묶음은 코디네이터만 맡긴다. worker 가 자기 워크트리에서 부르면 다른 worker 의 PR 까지 함께 머지할 수 있다.

import { batchOf } from "../../core/queue-settings.ts"
import { isObject } from "../../core/json.ts"
import type { Config } from "../config.ts"
import { real } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { withNext } from "../help/next.ts"

export const BATCH_OPTION = "--batch"
export const BATCH_RESUME_OPTION = "--batch-resume"

export const BATCH_DISABLED = withNext(
  "이 저장소는 묶어서 머지하기를 켜지 않았다(queue.batch)",
  '코디네이터가 혼자 검사할 경로를 정해 `orch config set --json queue.batch \'{"enabled":true,"risky_paths":["<경로>"]}\'` 로 켠다',
)
const FROM_WORKER = withNext("worker 워크트리에서는 PR 을 묶어 맡기지 못한다", "코디네이터가 저장소의 주 checkout 에서 같은 명령을 부른다")

// 주 checkout 이 아닌 워크트리인가. 폴더의 저장소를 읽지 못해도 맡기지 않는 쪽으로 본다
function linkedWorktree(dir: string): boolean {
  const shown = git(dir, ["rev-parse", "--show-toplevel"])
  if (shown.code !== 0 || !shown.stdout.trim()) return true
  const top = real(shown.stdout.trim())
  return top !== mainCheckout(top)
}

function insideRepository(dir: string): boolean {
  const done = git(dir, ["rev-parse", "--is-inside-work-tree"])
  return done.code === 0 && done.stdout.trim() === "true"
}

// 묶음을 맡길 수 없는 까닭. 맡길 수 있으면 null 이다. cwd 는 부른 폴더다. git 저장소가 아닌 곳에서 --repo 로 불렀으면 repo 만 본다
export function batchEntryProblem(repo: string, cwd: string, config: Config): string | null {
  if (linkedWorktree(repo) || (insideRepository(cwd) && linkedWorktree(cwd))) return FROM_WORKER
  return batchOf(config) ? null : BATCH_DISABLED
}

// 래퍼가 띄운 마무리를 큐에 넘기는 환경 변수. 큐는 묶음 기록에 적어 이어받은 큐가 마무리를 다시 띄울 수 있게 한다.
// 값은 `{"<PR 번호>": ["마무리에 넘긴 인자", ...]}` JSON 이다. 마무리를 띄우지 않았으면(--no-finish) 빈 객체다
export const BATCH_FINISH_ENV = "ORCH_QUEUE_BATCH_FINISH"

export function readFinishArgs(raw: string | undefined): Map<number, string[]> {
  const found = new Map<number, string[]>()
  if (!raw) return found
  const data: unknown = JSON.parse(raw)
  if (!isObject(data)) throw new Error(`${BATCH_FINISH_ENV} 가 객체가 아니다`)
  for (const [pr, args] of Object.entries(data)) {
    if (!/^[1-9]\d*$/.test(pr) || !Array.isArray(args) || !args.every((arg) => typeof arg === "string")) throw new Error(`${BATCH_FINISH_ENV} 의 ${pr} 칸이 틀렸다`)
    found.set(Number(pr), args as string[])
  }
  return found
}
