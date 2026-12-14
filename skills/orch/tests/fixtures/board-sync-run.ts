// script-server.ts 가 board-sync 의 main 을 같은 프로세스에서 부르는 진입점이다. orca, board.ts 는 실제 자식으로 돈다.
// GitHub 는 작업 폴더 state.json 의 메모리 모델(board-github.ts)이 답한다. 진입점 계약을 보는 테스트는 이 파일을 실제로 띄운다
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { main } from '../../scripts/board/board-sync.ts'
import { resetEntry } from './entry-reset.ts'
import { withBoardGitHub } from './board-github.ts'

export async function serve(argv: string[]): Promise<number> {
  resetEntry()
  return withBoardGitHub(process.cwd(), async () => main(argv))
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  withBoardGitHub(process.cwd(), async () => main(process.argv.slice(2))).then((code) => { process.exitCode = code })
}
