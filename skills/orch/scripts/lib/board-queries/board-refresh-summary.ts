// 마지막 보드 새로 고침의 요약 파일을 보드 창에 알려 준다. 형식은 lib/board/refresh-summary.schema.ts 가 정의한다.
import { existsSync } from "node:fs"
import { boardPath } from "../board/board-file.ts"
import { refreshStore } from "../board/refresh-state.ts"
import { resolve } from "node:path"
import { mainCheckout } from "../git.ts"
import { handOverStatePath } from "../state-layout.ts"

export { readSummary } from "../board/refresh-summary.ts"

// 보드 창이 이 경로의 파일을 읽는다. 파일이 없어지면 창이 다시 묻는다
export const boardSummaryPath = (repo: string): string => handOverStatePath(mainCheckout(repo), "refresh-summary.json")

// 훅은 Node 내장 모듈을 불러올 수 없어 이 명령으로 경로를 받는다. argv 는 스크립트 뒤 인자다. 종료 코드를 돌려준다
export function main(argv: string[]): number {
  const repo = argv[0]
  if (!repo) {
    process.stderr.write("사용법: board-refresh-summary.ts DIR\n")
    return 2
  }
  process.stdout.write(boardSummaryPath(resolve(repo)) + "\n")
  if (argv[1] === "--with-round") {
    const root = mainCheckout(resolve(repo))
    const file = boardPath(root)
    if (existsSync(file)) process.stdout.write(resolve(refreshStore(file, root).dir, "round.json") + "\n")
  }
  return 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
