// 자식 프로세스의 보드 쓰기를 FAKE_LOG 에 `board <동작> --file <파일>` 줄로 남긴다. 쓰기는 실제 보드 저장소가 한다.
// 예전 가짜 board 명령(board.py)이 남기던 호출 기록과 같은 꼴이라 테스트가 쓰기 순서를 그대로 본다. 동작은 opArgs 의 명령 꼴로 적는다
import { appendFileSync } from 'node:fs'
import { readBoardOrEmpty } from '../../../../modules/work-board/store.ts'
import { boardWriteSeam } from '../../scripts/lib/board/board-file.ts'
import { opArgs } from '../../scripts/lib/board/board-ops.ts'

const log = process.env.FAKE_LOG
if (log) {
  boardWriteSeam.before = (file, plan) => {
    const planned = Array.isArray(plan) ? plan : plan(readBoardOrEmpty(file))
    for (const op of Array.isArray(planned) ? planned : []) appendFileSync(log, `board ${opArgs(op).join(' ')} --file ${file}\n`)
  }
}
