// Claude Code 와 Codex 모두 PreToolUse 에 tool_name: Bash 와 tool_input.command 를 보내고 같은 거부 응답을 읽는다.
// worker 가 열린 PR 을 맡은 동안 worker_done 을 보내면 거부한다.
// 터미널, 지시서, PR 을 확인하지 못하면 통과시킨다(fail-open). 완료 보고를 영영 막으면 worker 가 멈춘다.
import { readFileSync } from "node:fs"
import { readyCommand } from "../scripts/core/verification.ts"
import { launchSkipsPr } from "../scripts/lib/spec/completion.ts"
import { github } from "../scripts/lib/github/port.ts"
import { readLaunch } from "../scripts/lib/launch/launched.ts"
import { markCodexSession } from "../scripts/lib/machine/session-version.ts"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { assignsMergeToHuman, branchesOf } from "../scripts/lib/spec/spec.ts"
import { activeWorkers } from "../scripts/lib/worker/worker-terminal.ts"
import { commandStart, directRun, hookInvocation, mask, pieces, stripHeredocs } from "./shell-text.ts"

const SEND = /^(?:[^\s]+\/)?orca\s+orchestration\s+send(?=\s|$)/
const OPTIONS = /(?:^|\s)--(type|outcome|from|task-id|dispatch-id)(?:=|\s+)([^\s()]+)/g

async function blockReason(command: string, cwd: string): Promise<string | null> {
  const text = stripHeredocs(command)
  const masked = mask(text)
  const deadline = Date.now() + 7_000

  for (const part of pieces(masked)) {
    const start = commandStart(masked, part)
    const piece = masked.slice(start, part.end)
    if (!SEND.test(piece)) continue
    const flags = new Map(
      [...piece.matchAll(OPTIONS)].map((match) => {
        const valueStart = start + match.index + match[0].length - match[2].length
        const value = text.slice(valueStart, valueStart + match[2].length).replace(/^(['"])(.*)\1$/, "$2")
        return [match[1], value]
      }),
    )
    if (flags.get("type") !== "worker_done" || flags.get("outcome") === "failed") continue
    const handle = process.env.ORCA_TERMINAL_HANDLE || flags.get("from")
    if (!handle || !/^term_[\w-]+$/.test(handle)) continue
    const workers = await activeWorkers([handle], { deadline })
    if (!workers.ok) return null
    const dispatch = workers.found.get(handle)?.dispatchId
    if (!dispatch || (flags.has("dispatch-id") && flags.get("dispatch-id") !== dispatch)) continue
    const launch = readLaunch(cwd, dispatch)
    if (!launch?.spec || launch.terminal !== handle || launch.completion === "none") continue
    if (flags.has("task-id") && flags.get("task-id") !== launch.task) continue
    const spec = readFileSync(launch.spec, "utf8")
    if (assignsMergeToHuman(spec) || launchSkipsPr(false, spec)) continue
    const branch = launch.branch ?? branchesOf(spec)[0]
    const timeoutMs = deadline - Date.now()
    if (!branch || timeoutMs <= 0) continue
    // 직전 조회 뒤 머지되었을 수 있어 캐시를 쓰지 않는다.
    const listed = github().pulls.list(
      { state: "open", head: branch, fields: "number,headRefName,isCrossRepository", order: "head-first" },
      { cwd: launch.worktree, timeoutMs, killSignal: "SIGKILL", cache: false, repoFromCwd: true },
    )
    if (!listed.ok || !Array.isArray(listed.value)) continue
    const rows = listed.value as { number: number; headRefName: string; isCrossRepository: boolean }[]
    const pr = rows.find((row) => row?.headRefName === branch && row.isCrossRepository === false && Number.isSafeInteger(row.number) && row.number > 0)
    if (pr) return `PR #${pr.number} 이 열려 있다. CI 와 리뷰를 기다려 \`${readyCommand(pr.number)}\` 로 준비됨을 보내고, 머지를 확인한 뒤에 worker_done 을 보낸다.`
  }
  return null
}

// 훅 입력을 읽어 막을 이유가 있으면 거절 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  const invocation = hookInvocation(readInput?.())
  const reason = invocation ? await blockReason(invocation.command, invocation.cwd).catch(() => null) : null
  if (reason) {
    const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
    await new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n", () => resolve()))
  }
  return 0
}

if (directRun(import.meta)) {
  await markCodexSession()
  limitStateWait()
  await main()
  process.exit(0)
}
