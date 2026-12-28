// 창이 읽을 보드 파일 경로를 orch 와 같은 규칙(skills/orch/scripts/lib/board/board-file.ts 의 boardPath)으로 정한다.
// stdout: { path: string|null, error: string|null } 한 줄. 설정이 잘못됐거나 작업 폴더를 정하지 못하면 path 는 null, error 에 이유다.
import { parseArgs } from "node:util"
import { boardPath } from "../../../skills/orch/scripts/lib/board/board-file.ts"
import { ConfigError } from "../../../skills/orch/scripts/core/config.ts"
import { StateUnavailable } from "../../../skills/orch/scripts/lib/folder-place.ts"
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
    io.stderr("사용법: board-file.ts --repo <폴더>\n")
    return 2
  }
  try {
    io.stdout(`${JSON.stringify({ path: boardPath(repo), error: null })}\n`)
    return 0
  } catch (e) {
    if (!(e instanceof ConfigError || e instanceof StateUnavailable)) throw e
    io.stdout(`${JSON.stringify({ path: null, error: e.message })}\n`)
    return 0
  }
}

if (import.meta.main) process.exitCode = main()
