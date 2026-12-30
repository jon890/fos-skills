// 부모가 생존 시각을 쓸 수 있도록 프로세스 조회와 보류 알림은 별도 자식에서 한다.
import { isLoopProcess, registeredRuns, tickPids } from "../lib/coordinator/loop.ts"
import { sendNotice } from "../lib/coordinator/run-notice.ts"
import { isTestCommand, processes, repoArgOf } from "../lib/queue/queue-process.ts"

export type Previous = { pid: number; since: number }
type Check = { repo: string; parent: number; slow?: number; previous: Previous[] }

export function holdReason(check: Check, inspect = isLoopProcess, list = processes): string | null {
  const { repo, parent, slow, previous } = check
  for (const { pid, since } of previous) {
    if (pid === parent) continue
    const live = inspect(pid, { repo, since })
    if (live !== false) return live === null ? `이전 담당의 종료를 확인하지 못했다(pid ${pid})` : `이전 담당이 실행 중이다(pid ${pid})`
  }
  // 부모가 마지막으로 띄운 자식까지 보려면 부모 확인 뒤 목록을 새로 읽어야 한다.
  const rows = list()
  if (!rows?.length) return "프로세스 목록을 읽지 못했다"
  for (const { pid, command } of rows) {
    if (pid === parent || pid === slow || pid === process.pid || isTestCommand(command)) continue
    if (!/(?:^|[/\s])(?:orch-loop|launch-worker|resume-worker|launch-check)\.(?:ts|js)(?:\s|$)/.test(command)) continue
    if (command.includes("orch-loop.") && !/ --(?:tick|foreground|launch-check)(?: |$)/.test(command)) continue
    const named = repoArgOf(command)
    if (named && named !== repo && !/(?:launch|resume)-worker\./.test(command)) continue
    return `앞 실행이 남았거나 담당 저장소를 확인하지 못했다(pid ${pid})`
  }
  return null
}

export function reportHold(repo: string, reason: string, notified: string[], runs = registeredRuns, send = sendNotice) {
  const sent: string[] = []
  for (const { run } of runs(repo)) {
    try {
      if (!notified.includes(run)) send("LAUNCH-WAIT-OWNER", null, `${reason}. 새 시작만 보류한다. 이전 담당과 남은 실행의 종료를 확인한 뒤 다시 심사한다.`, run, repo)
      sent.push(run)
    } catch {
      /* 다음 틱에 이 Run만 다시 알린다 */
    }
  }
  return sent
}

if (import.meta.main && process.argv[2] === "ticks") {
  console.log(JSON.stringify(tickPids(processes() ?? [], process.argv[3])))
} else if (import.meta.main) {
  const input = JSON.parse(process.argv[2])
  let reason: string | null
  try {
    reason = holdReason(input)
  } catch {
    reason = "이전 담당과 남은 실행을 확인하지 못했다"
  }
  const notified = reason ? reportHold(input.repo, reason, input.reason === reason ? input.notified : []) : []
  console.log(JSON.stringify({ reason, notified }))
}
