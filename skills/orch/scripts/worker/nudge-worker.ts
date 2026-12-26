// 화면 읽기 전용 명령. 옛 깨우기 입력은 Orca 메시지로 대체됐다.
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { orcaJson } from "../lib/orca.ts"
import { classify, LINE_BREAK, screenLines } from "../core/screen.ts"
import { renderHelp } from "../lib/help/format.ts"
import { SCREEN } from "../lib/help/worker.ts"
import { retiredMain } from "../lib/retired.ts"

// readInput 은 --classify 가 읽을 화면 글이다. 기본은 표준 입력이고, 테스트가 바꿔 넣는다
export function main(argv: string[], readInput: () => string = () => readFileSync(0, "utf8")): number {
  const options = { terminal: { type: "string" }, state: { type: "boolean" }, classify: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const
  // 옛 --text/--msg-id 호출도 옵션 파싱 오류 대신 안내한다.
  if (!argv.some((a) => a === "--state" || a === "--classify" || a === "--help" || a === "-h")) return retiredMain("orch worker nudge")
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    console.error(String(e))
    return 2
  }
  if (values.help) {
    console.log(renderHelp(SCREEN))
    return 0
  }
  if (values.classify) {
    console.log(classify(readInput().split(LINE_BREAK)))
    return 0
  }
  if (!values.state || !values.terminal) return 2
  const got = orcaJson<Record<string, unknown>>(["terminal", "read", "--terminal", values.terminal, "--screen"])
  if (!got.ok) {
    console.error(got.error)
    return 5
  }
  console.log(classify(screenLines(got.data)))
  return 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2))
