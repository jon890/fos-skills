// 이 세션의 /board 창이 보는 보드 파일과, 명령이 쓰는 보드 파일이 다른지 알린다.
// 창은 Claude 를 띄운 폴더의 보드를 보고(extensions/work-board/hooks/register.js 의 startFolder, loadFile), 명령은 부른 폴더나 --repo 의 보드에 쓴다.
// 두 파일이 다르면 명령은 성공하는데 창에는 아무것도 보이지 않는다(2026-12-17 사용자 보고).
// 알림은 stderr 한 줄이고 쓰기와 종료 코드는 바꾸지 않는다.
//   BOARD-OTHER <쓴 파일>: ...           창이 다른 파일을 본다
//   BOARD-MISS <항목 또는 -> <없는 파일>: ...   대상 저장소에 보드가 없어 띄운 worker 를 붙이지 못했다
// 띄운 폴더는 세션 시작 훅(hooks/multi-mac-env.ts)이 ORCH_SESSION_ROOT 에 적는다. 압축 때 바뀌는 ORCH_SESSION_CWD 로 대신하지 않는다.
// 띄운 폴더를 모르면(Claude 밖의 셸, 훅이 적지 못한 세션, 부모 세션에서 물려받은 값) 창과 비교하지 않는다.
import { existsSync } from "node:fs"
import { realPath } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { shQuote } from "../py.ts"
import { boardIdOf, boardNoneOf } from "../spec/spec.ts"
import { boardPath } from "./board-file.ts"
import { existsMoved } from "../folder-paths.ts"

// 창이 보는 보드 파일. 띄운 폴더를 모르거나 그 폴더의 설정이 깨져 고를 수 없으면 null 이다
export function windowBoard(env: NodeJS.ProcessEnv = process.env): string | null {
  const start = env.ORCH_SESSION_ROOT
  const own = !!env.ORCH_SESSION_ROOT_ID && env.ORCH_SESSION_ROOT_ID === env.CLAUDE_CODE_SESSION_ID
  if (!start || !own || !existsSync(start)) return null
  try {
    return realPath(boardPath(mainCheckout(start)))
  } catch {
    return null
  }
}

// 창이 file 이 아닌 다른 보드를 보면 그 파일, 같거나 모르면 null
function otherWindow(file: string): string | null {
  const shown = windowBoard()
  return shown && shown !== realPath(file) ? shown : null
}

const shareBoard = (repo: string, board: string) => `orch config set finish.board ${shQuote(board)} --repo ${shQuote(mainCheckout(repo))}`

const otherLine = (repo: string, file: string, shown: string) =>
  `BOARD-OTHER ${file}: 이 세션의 /board 창은 ${shown} 를 봐서 방금 쓴 내용이 보이지 않는다. 한 창에서 보려면 코디네이터가 \`${shareBoard(repo, shown)}\` 로 같은 보드를 쓰게 한다(이미 적은 항목은 옮겨지지 않는다)`

// 보드에 쓴 명령이 부른다. 창이 보는 파일에 썼으면 null
export function otherBoardNotice(repo: string, file: string): string | null {
  const shown = otherWindow(file)
  return shown ? otherLine(repo, file, shown) : null
}

// worker 를 띄우고 보드 등록(board.ts 의 registerBoard)을 마친 명령이 부른다. text 는 지시서 본문이다.
// 보드를 쓰지 않는 저장소의 띄우기는 알리지 않는다. 지시서가 항목 id 를 적었거나 창이 보는 다른 보드가 있을 때만 놓친 것으로 본다
export function launchBoardNotice(repo: string, text: string): string | null {
  if (boardNoneOf(text)) return null
  const file = boardPath(repo)
  const shown = otherWindow(file)
  if (existsMoved(file)) return shown ? otherLine(repo, file, shown) : null
  const id = boardIdOf(text)?.id
  if (!id && !(shown && existsSync(shown))) return null
  return `BOARD-MISS ${id ?? "-"} ${file}: 대상 저장소에 보드 파일이 없어 worker 를 보드 항목에 붙이지 못했다. 코디네이터가 \`${shareBoard(repo, shown ?? "<코디네이터 보드 파일>")}\` 로 같은 보드를 쓰게 하면 다음 띄우기부터 붙는다`
}
