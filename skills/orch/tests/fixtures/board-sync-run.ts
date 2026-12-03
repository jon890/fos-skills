// script-server.ts 가 board-sync 의 main 을 같은 프로세스에서 부르는 진입점이다. gh, orca, board.ts 는 실제 자식으로 돈다
import { main } from '../../scripts/board/board-sync.ts'
import { resetEntry } from './entry-reset.ts'

export async function serve(argv: string[]): Promise<number> {
  resetEntry()
  return main(argv)
}
