// PreToolUse(Bash) hook: Codex 주간 사용량이 머신 설정의 상한(limits.codex_weekly)에 이르렀으면 Orca 로 직접 Codex worker 를 깨우는 호출을 거부한다.
//
// `orch worker send` 는 상한을 보지만, `orca orchestration send --to dispatch:<id>` 와 `orca orchestration reply --id <메시지>` 는 그 길을 지나지 않는다.
// Orca 는 일을 끝낸 worker 에게 간 글로도 세션을 깨운다.
//
// 판정: 명령을 나누는 방법은 block-codex-exec.ts 와 같다. send 는 `--to` 의 dispatch 를, reply 는 메일함에서 그 메시지를 보낸 dispatch 를 찾는다.
//     그 dispatch 의 에이전트가 codex 일 때만 막는다. Run 이나 터미널로 보내는 보고(`--to run:`, worker_done)는 보지 않는다.
//     상한에 이르지 않았으면 orca 를 부르지 않는다. 대상을 찾지 못하면 통과시킨다(fail-open).
//
// 판정하지 못하는 것: 변수나 명령 치환에 든 id, 메일함의 최근 200개 밖의 메시지, block-codex-exec.ts 가 보지 못하는 꼴.

import { isObject, objectOr } from "../scripts/core/json.ts"
import { senderOf } from "../scripts/core/message-fields.ts"
import { codexCapBlock } from "../scripts/lib/accounts/codex-cap.ts"
import { orcaJson } from "../scripts/lib/orca.ts"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { someCommand, withinHook } from "./block-codex-exec.ts"
import { Lexer } from "./block-unqueued-heavy.ts"
import { directRun, hookCommand } from "./shell-text.ts"

type Json = Record<string, unknown>
type Target = { dispatch: string } | { message: string }

const DISPATCH = /^dispatch:([\w-]+)$/

function valueOf(args: string[], flag: string): string {
  const at = args.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`))
  return at < 0 ? "" : args[at] === flag ? (args[at + 1] ?? "") : args[at].slice(flag.length + 1)
}

function targetOf(program: string, args: string[]): Target | null {
  if (program !== "orca" && program !== "$ORCA" && program !== "${ORCA}") return null
  if (args[0] !== "orchestration") return null
  const dispatch = args[1] === "send" ? DISPATCH.exec(valueOf(args, "--to"))?.[1] : undefined
  if (dispatch) return { dispatch }
  const message = args[1] === "reply" ? valueOf(args, "--id") : ""
  return /^[\w-]+$/.test(message) ? { message } : null
}

function dispatchOf(target: Target): string | null {
  if ("dispatch" in target) return target.dispatch
  const read = orcaJson<Json>(["orchestration", "inbox", "--limit", "200"])
  const rows = read.ok && Array.isArray(read.data.messages) ? read.data.messages.filter(isObject) : []
  const row = rows.find((one) => one.id === target.message)
  return row ? (DISPATCH.exec(senderOf(row))?.[1] ?? null) : null
}

function isCodex(dispatch: string): boolean {
  const shown = orcaJson<Json>(["orchestration", "worker-show", "--dispatch", dispatch])
  if (!shown.ok) return false
  const options = objectOr(objectOr(shown.data.worker).startOptions)
  const launch = objectOr(options.launch)
  return (objectOr(launch.effective).agent || objectOr(launch.requested).agent || options.agent) === "codex"
}

// 늘 0 이다. 막을 때만 거절 JSON 을 낸다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  const command = hookCommand(readInput?.())
  if (command === null || !process.env.ORCA_TERMINAL_HANDLE) return 0
  const targets: Target[] = []
  someCommand(Lexer.read(command), (program, args) => {
    const target = targetOf(program, args)
    if (target) targets.push(target)
    return false
  })
  if (targets.length === 0) return 0
  const reason = withinHook(() => {
    const capped = codexCapBlock()
    if (!capped) return null
    const dispatch = targets.map(dispatchOf).find((one) => one !== null && isCodex(one))
    return dispatch
      ? `orch: ${dispatch} 는 Codex worker 이고 ${capped}. 글을 보내면 세션이 깨어나 상한을 넘겨 쓴다. \`orch worker send --dispatch ${dispatch}\` 를 부르면 이어 가는 방법을 알려 준다. 할 일이 끝난 worker 면 답하지 않고 \`orca orchestration worker-release --dispatch ${dispatch}\` 로 닫는다.`
      : null
  })
  if (reason === null) return 0
  const decision = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason }
  await new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ hookSpecificOutput: decision }) + "\n", () => resolve()))
  return 0
}

if (directRun(import.meta)) {
  limitStateWait()
  await main()
  process.exit(0)
}
