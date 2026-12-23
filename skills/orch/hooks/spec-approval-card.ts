// Stop 과 AskUserQuestion PreToolUse hook(스펙 확인을 묻는 질문만): 완성한 스펙의 승인 카드를 올린다. 에이전트가 카드 명령을 잊고 채팅으로만 물어도 카드가 남게 한다.
// 올리는 대상과 조건은 scripts/lib/spec/spec-card-raise.ts 가 갖는다. 이 파일은 훅 입력을 읽고 결과 줄을 systemMessage 로 낸다.
// 사용자가 AI_SDT_APPROVAL_CMD 를 다른 승인 도구로 정했거나 Orca 터미널이 아니면 아무것도 하지 않는다.
// 응답 끝과 질문을 막지 않는다. 늘 0 이고, 실패하면 SPEC-CARD-FAIL 한 줄만 낸다.
import { readFileSync } from "node:fs"
import { APPROVAL_CMD_SUFFIX } from "./approval-env.ts"
import { directRun } from "./shell-text.ts"

// 검토 뒤 더 묻는 인터뷰 질문 앞에서는 스펙이 아직 바뀌므로, 스펙 확인을 묻는 질문 앞에서만 올린다
const CONFIRM_QUESTION = /(?:스펙|spec\.md)[\s\S]{0,40}?(?:확인|확정|승인)|이대로\s*(?:확정|진행)/

function applies(input: Record<string, unknown>): boolean {
  if (input.hook_event_name === "Stop") return true
  return input.hook_event_name === "PreToolUse" && input.tool_name === "AskUserQuestion" && CONFIRM_QUESTION.test(JSON.stringify(input.tool_input ?? {}))
}

// 테스트는 readInput 으로 입력을 넘기고 write 로 훅의 출력만 받는다
export async function main(
  readInput: () => string = () => readFileSync(0, "utf8"),
  write: (text: string, done: () => void) => unknown = (text, done) => process.stdout.write(text, done),
): Promise<number> {
  let lines: string[] = []
  try {
    const input = JSON.parse(readInput()) as Record<string, unknown>
    const terminal = process.env.ORCA_TERMINAL_HANDLE
    const tool = process.env.AI_SDT_APPROVAL_CMD
    if (!applies(input) || !terminal || (tool && !tool.endsWith(APPROVAL_CMD_SUFFIX))) return 0
    // Orca 터미널이 아닌 세션의 턴마다 orch 전체를 읽지 않게 여기서 부른다
    const { limitStateWait } = await import("../scripts/lib/state-layout.ts")
    const { raiseSpecCards } = await import("../scripts/lib/spec/spec-card-raise.ts")
    limitStateWait()
    lines = await raiseSpecCards({
      cwd: typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd(),
      terminal,
      transcript: typeof input.transcript_path === "string" ? input.transcript_path : null,
    })
  } catch (error) {
    lines = [`SPEC-CARD-FAIL 스펙 승인 카드 훅이 실패했다: ${String((error as Error)?.message ?? error).split("\n")[0]}`]
  }
  if (lines.length) await new Promise<void>((done) => void write(JSON.stringify({ systemMessage: lines.join("\n") }) + "\n", done))
  return 0
}

if (directRun(import.meta)) {
  await main()
  process.exit(0)
}
