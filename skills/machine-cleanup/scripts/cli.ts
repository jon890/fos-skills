// 이 폴더의 명령이 함께 쓰는 인자 읽기. 읽는 법은 kit 의 cli.ts 가 소유하고, 여기서는 도움말과 사용법 오류를 출력한다.

import { write } from "./io.ts"
import { parseCli, type Parsed, type Spec, UsageError } from "./kit/cli.ts"

export { parseCli, type Spec, UsageError }

// 명령 하나의 이름, 사용법 문장, 도움말, 옵션 명세. 사용법 오류는 `usage` 와 `prog: error: 이유` 를 stderr 에 내고 2 다
export type Entry = { prog: string; usage: string; help: string; spec: Spec }

export function readArgs(argv: string[], entry: Entry): Parsed | number {
  let parsed: Parsed
  try {
    parsed = parseCli(argv, entry.spec)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    write(2, `${entry.usage}${entry.prog}: error: ${error.message}\n`)
    return 2
  }
  if (parsed.help) {
    write(1, entry.help)
    return 0
  }
  return parsed
}
