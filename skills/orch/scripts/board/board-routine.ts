// `orch board routine <이름>` 은 보드 창의 요청문이 가리키는 절차를 낸다. 글만 내고 보드나 다른 상태는 바꾸지 않는다.
// 절차의 글은 lib/help/routines.ts 가 갖는다.
//
// 종료 코드: 0 절차를 냈다, 2 사용법 오류(이름이 없거나 모른다)
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { boardHelp } from "../lib/help/board.ts"
import { routineText } from "../lib/help/routines.ts"

const OPTIONS = { help: { type: "boolean", short: "h" } } as const

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch {
    console.error(boardHelp("routine", []))
    return 2
  }
  if (parsed.values.help) {
    console.log(boardHelp("routine", []))
    return 0
  }
  const text = parsed.positionals.length === 1 ? routineText(parsed.positionals[0]) : undefined
  if (text === undefined) {
    console.error(boardHelp("routine", []))
    return 2
  }
  console.log(text)
  return 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
