// 보드용 승인 명령은 이 모듈을 통해 승인 기록과 터미널을 조회한다.
import { resolve } from "node:path"
import { approvalRoot } from "../board/board-file.ts"
import { handOverStatePath } from "../state-layout.ts"

export { checkSelfWorker, recordPress, readApprovals, readPressSignal } from "../board/approvals.ts"

// 보드 창이 이 경로의 파일을 읽는다. 파일이 없어지면 창이 다시 묻는다
export const boardApprovalPath = (repo: string): string => handOverStatePath(approvalRoot(repo), "approvals.json")

// 승인 조회가 시작될 때 훅에 경로를 한 번 넘긴다. 훅은 Node 내장 모듈을 불러올 수 없다.
// argv 는 스크립트 뒤 인자다. 종료 코드를 돌려준다
export function main(argv: string[]): number {
  const repo = argv[0]
  if (!repo) {
    process.stderr.write("사용법: board-approvals.ts DIR\n")
    return 2
  }
  process.stdout.write(boardApprovalPath(resolve(repo)) + "\n")
  return 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
