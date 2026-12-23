// Codex worker 가 열린 PR 의 CI 와 머지 전 검사를 기다린다며 턴을 끝내려 하면 Stop 훅이 한 번 되돌리고 전경 대기를 안내한다.
// 기다리는 중에 턴이 끝나면 Orca 가 「Worker stopped without reporting」 을 코디네이터에게 바로 보내 코디네이터 턴이 대기마다 소모된다(2026-12-18, 2026-12-21).
//
// 되돌리는 조건(모두 만족):
//   - 이 터미널이 살아 있는 worker 이고 띄우기 기록의 지시서가 PR 을 맡겼다(머지를 사람에게 맡기거나 PR 을 열지 않는 일은 통과)
//   - worker 의 브랜치에 열린 PR 이 있다
//   - 대화 기록 끝부분에서 실행한 도구 호출 가운데 마지막 일(push, `orch queue gate`, `orch ci log`, PR 생성, 리뷰 회신)이 마지막 질문(ask)과 준비됨 보고보다 뒤다
// 통과하는 경우: 질문이나 준비됨 보고를 보내고 기다리는 중, stop_hook_active(앞 거부로 이미 한 번 이어 갔다), 그 밖에 상태를 확인하지 못한 모든 경우(fail-open).
// 한 번만 되돌린다. 두 번째 종료는 막지 않아 worker 가 영영 못 끝내지 않는다.
// 사람이 맡은 차례를 기다리는 대기는 지시서가 머지를 사람에게 맡긴 경우로만 알아본다.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { readyCommand } from "../scripts/core/verification.ts"
import { launchSkipsPr } from "../scripts/lib/spec/completion.ts"
import { github } from "../scripts/lib/github/port.ts"
import { readLaunch } from "../scripts/lib/launch/launched.ts"
import { markCodexSession } from "../scripts/lib/machine/session-version.ts"
import { limitStateWait } from "../scripts/lib/state-layout.ts"
import { assignsMergeToHuman, branchesOf } from "../scripts/lib/spec/spec.ts"
import { activeWorkers } from "../scripts/lib/worker/worker-terminal.ts"
import { directRun, mask } from "./shell-text.ts"

const TAIL_BYTES = 256 * 1024
const WORK = /orch\s+queue\s+gate|orch\s+ci\s+log|git\s+push|gh\s+pr\s+create|orch\s+pr\s+reply/
const WAITING = /orch\s+worker\s+ask|orchestration\s+ask|--type[= ]+["']?(?:question|escalation|ask)|worker\s+report\b[^\n&;|]*--ready\b/

type Executed = { text: string; failed: boolean }

// 대화 기록(JSONL)에서 실제로 실행한 도구 호출의 명령을 순서대로 낸다. 어시스턴트 설명과 도구 출력에 든 명령 글자는 세지 않는다.
// 호출의 결과(function_call_output)가 0 이 아닌 종료 코드를 알리면 failed 다. `gate && report` 에서 gate 가 3 으로 끝나면 report 는 실행되지 않았다.
// 꼬리만 읽어 첫 줄이 잘렸거나 알 수 없는 줄은 건너뛴다
function executedCommands(tail: string): Executed[] {
  const calls: { id: string | null; text: string }[] = []
  const exits = new Map<string, number>()
  // 오래 걸리는 명령은 첫 결과가 세션 ID 만 알리고, 종료 코드는 write_stdin 으로 폴링한 호출의 결과에 온다. 그 호출을 원래 호출에 잇는다
  const sessionOwner = new Map<string, string>()
  const pollOwner = new Map<string, string>()
  for (const line of tail.split("\n")) {
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const body = bodyOf(record)
    if (!body) continue
    if (body.type === "function_call_output" || body.type === "local_shell_call_output") {
      if (typeof body.call_id !== "string") continue
      const owner = pollOwner.get(body.call_id) ?? body.call_id
      const text = typeof body.output === "string" ? body.output : JSON.stringify(body.output ?? "")
      const session = /session[ _]?id"?[: ]+(\d+)/i.exec(text)?.[1]
      if (session && !sessionOwner.has(session)) sessionOwner.set(session, owner)
      const code = exitCodeOf(body.output)
      if (code !== null) exits.set(owner, code)
      continue
    }
    if (body.type !== "function_call" && body.type !== "local_shell_call") continue
    let args: unknown = body.arguments ?? body.action
    if (typeof args === "string") {
      try {
        args = JSON.parse(args)
      } catch {
        continue
      }
    }
    if (typeof args !== "object" || args === null) continue
    const polled = (args as { session_id?: unknown }).session_id
    if (polled !== undefined && typeof body.call_id === "string") {
      const owner = sessionOwner.get(String(polled))
      if (owner) pollOwner.set(body.call_id, owner)
      continue
    }
    const { cmd, command } = args as { cmd?: unknown; command?: unknown }
    const text = [cmd, command].find((value) => typeof value === "string" || Array.isArray(value))
    const id = typeof body.call_id === "string" ? body.call_id : null
    if (typeof text === "string") calls.push({ id, text })
    else if (Array.isArray(text)) calls.push({ id, text: text.filter((word) => typeof word === "string").join(" ") })
  }
  return calls.map(({ id, text }) => ({ text, failed: id !== null && (exits.get(id) ?? 0) !== 0 }))
}

type Body = { type?: unknown; payload?: unknown; arguments?: unknown; action?: unknown; call_id?: unknown; output?: unknown }

function bodyOf(record: unknown): Body | null {
  if (typeof record !== "object" || record === null) return null
  const row = record as Body
  return typeof row.payload === "object" && row.payload !== null ? (row.payload as Body) : row
}

// Codex 의 명령 결과는 글(`Process exited with code 3`)이거나 {output, metadata: {exit_code}} 를 글로 만든 JSON 이다
function exitCodeOf(output: unknown): number | null {
  const text = typeof output === "string" ? output : JSON.stringify(output ?? "")
  const found = /exit(?:ed)?(?: with)? code[": ]*(\d+)|"exit_code":\s*(\d+)/i.exec(text)
  const code = found ? Number(found[1] ?? found[2]) : NaN
  return Number.isSafeInteger(code) ? code : null
}

// 도구 호출을 줄바꿈으로 이어 붙인 글에서 패턴이 마지막으로 나온 자리다. 한 호출 안의 `gate && report` 도 앞뒤가 갈린다.
// skipFailed 를 주면 실패한 호출은 건너뛴다. 실패한 호출 안의 준비 보고는 실행되지 않았을 수 있어 세지 않는다
function lastIndex(commands: Executed[], pattern: RegExp, options: { skipFailed?: boolean; unquoted?: boolean } = {}): number {
  let found = -1
  let offset = 0
  for (const { text, failed } of commands) {
    if (!(options.skipFailed && failed)) {
      // 따옴표 안(질문과 보고 본문에 인용된 명령)은 같은 길이의 다른 글자로 가려 작업으로 세지 않는다
      const searched = options.unquoted ? mask(text) : text
      for (const match of searched.matchAll(new RegExp(pattern.source, "g"))) found = offset + match.index
    }
    offset += text.length + 1
  }
  return found
}

function tailOf(file: string): string | null {
  try {
    const size = statSync(file).size
    const length = Math.min(size, TAIL_BYTES)
    const fd = openSync(file, "r")
    try {
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, size - length)
      return buffer.toString("utf8")
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

async function blockReason(input: Record<string, unknown>): Promise<string | null> {
  if (input.stop_hook_active === true) return null
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle || !/^term_[\w-]+$/.test(handle)) return null
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd()
  const deadline = Date.now() + 15_000
  const workers = await activeWorkers([handle], { deadline })
  if (!workers.ok) return null
  const dispatch = workers.found.get(handle)?.dispatchId
  if (!dispatch) return null
  const launch = readLaunch(cwd, dispatch)
  if (!launch?.spec || launch.terminal !== handle || launch.completion === "none") return null
  if (!existsSync(launch.spec)) return null
  const spec = readFileSync(launch.spec, "utf8")
  if (assignsMergeToHuman(spec) || launchSkipsPr(false, spec)) return null
  const branch = launch.branch ?? branchesOf(spec)[0]
  const timeoutMs = deadline - Date.now()
  if (!branch || timeoutMs <= 0) return null
  // 직전 조회 뒤 머지되었을 수 있어 캐시를 쓰지 않는다.
  const listed = github().pulls.list(
    { state: "open", head: branch, fields: "number,headRefName,isCrossRepository", order: "head-first" },
    { cwd: launch.worktree, timeoutMs, killSignal: "SIGKILL", cache: false, repoFromCwd: true },
  )
  if (!listed.ok || !Array.isArray(listed.value)) return null
  const rows = listed.value as { number: number; headRefName: string; isCrossRepository: boolean }[]
  const pr = rows.find((row) => row?.headRefName === branch && row.isCrossRepository === false && Number.isSafeInteger(row.number) && row.number > 0)
  if (!pr) return null
  const transcript = typeof input.transcript_path === "string" ? tailOf(input.transcript_path) : null
  if (transcript === null) return null
  const commands = executedCommands(transcript)
  const work = lastIndex(commands, WORK, { unquoted: true })
  if (work < 0 || work < lastIndex(commands, WAITING, { skipFailed: true })) return null
  return `PR #${pr.number} 이 열려 있고 검사나 리뷰를 기다리는 중이다. 턴을 끝내지 말고 이 턴에서 \`orch queue gate ${pr.number} --wait\` 를 전경으로 실행한다. 종료 코드 3(GATE-PENDING)이면 같은 명령을 다시 실행한다. 통과하면 \`${readyCommand(pr.number)}\` 로 준비됨을 보낸다. 코디네이터나 사용자의 답이 필요하면 \`orch worker ask\` 로 묻고 끝낸다.`
}

// 훅 입력을 읽어 막을 이유가 있으면 Stop 거부 JSON 을 낸다. 늘 0 이다. 테스트는 readInput 으로 입력을 넘겨 이 프로세스에서 부른다
export async function main(readInput?: () => string): Promise<number> {
  let input: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(readInput ? readInput() : readFileSync(0, "utf8"))
    if (typeof parsed === "object" && parsed !== null) input = parsed as Record<string, unknown>
  } catch {
    input = null
  }
  const reason = input && input.hook_event_name === "Stop" ? await blockReason(input).catch(() => null) : null
  if (reason) await new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n", () => resolve()))
  return 0
}

if (directRun(import.meta)) {
  await markCodexSession()
  limitStateWait()
  await main()
  process.exit(0)
}
