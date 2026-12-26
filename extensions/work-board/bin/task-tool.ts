// 창이 저장소의 업무 도구 이름을 읽는다. stdout: { name: string|null, error: string|null } 한 줄.
import { parseArgs } from "node:util"
import { taskAdapter } from "../../../skills/orch/scripts/lib/board/task-adapters.ts"
import { ConfigError } from "../../../skills/orch/scripts/core/config.ts"
// 테스트가 같은 프로세스에서 부를 수 있게 출력을 받는다. 반환은 종료 코드다
export type ToolIo = { stdout(text: string): void; stderr(text: string): void }
const processIo: ToolIo = {
  stdout: (text) => {
    process.stdout.write(text)
  },
  stderr: (text) => {
    process.stderr.write(text)
  },
}

export function main(argv: string[] = process.argv.slice(2), io: ToolIo = processIo): number {
  let repo: string | undefined
  try {
    const parsed = parseArgs({ args: argv, options: { repo: { type: "string" } } })
    repo = parsed.values.repo
    if (!repo) throw Error("repo")
  } catch {
    io.stderr("사용법: task-tool.ts --repo <폴더>\n")
    return 2
  }
  try {
    io.stdout(`${JSON.stringify({ name: taskAdapter(repo)?.name ?? null, error: null })}\n`)
    return 0
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    io.stdout(`${JSON.stringify({ name: null, error: e.message })}\n`)
    return 0
  }
}

if (import.meta.main) process.exitCode = main()
