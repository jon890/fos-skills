// 이미 답한 질문을 닫아 상주 루프와 doctor 가 미답변으로 다시 알리지 않게 한다(lib/coordinator/questions.ts 의 「닫은 질문」 기록).
// 다른 맥에서 온 질문에 orca reply 로 답하면 답이 상대 맥 서버에만 남아 이쪽에서 답했는지 알 수 없다(2026-12-06 실측). 그때 쓴다.
// 사용자 결정(2026-12-10): 답하는 경로와 상관없이 쓰는 닫는 명령을 둔다.
// 사용법: orch question close <질문 id> --reason <이유>
// 짧은 출력: QUESTION-CLOSED <질문 id>. 종료 코드: 0 성공, 1 저장 오류, 2 사용법 오류.
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { dismissQuestion } from "../lib/coordinator/questions.ts"
import { renderHelp } from "../lib/help/format.ts"
import { QUESTION_CLOSE } from "../lib/help/tools.ts"

const USAGE = "사용법: orch question close <질문 id> --reason <이유>"

export function main(args: string[]): number {
  try {
    const options = { id: { type: "string" }, reason: { type: "string" }, help: { type: "boolean", short: "h" } } as const
    const { values } = parseArgs({ args: expandArgs(args, options), options })
    if (values.help) {
      console.log(renderHelp(QUESTION_CLOSE))
      return 0
    }
    const id = values.id?.trim()
    const reason = values.reason?.trim()
    if (!id || !reason) {
      console.error(`${USAGE}\n다음: orch question close --help 로 옵션을 확인한다`)
      return 2
    }
    dismissQuestion(id, reason)
    console.log(`QUESTION-CLOSED ${id}`)
    return 0
  } catch (error) {
    const usage = error instanceof TypeError
    const action = usage ? "orch question close --help 로 옵션을 확인한다" : "저장 오류를 고친 뒤 다시 부른다"
    console.error(`question close: ${(error as Error).message}. 다음: ${action}`)
    return usage ? 2 : 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
