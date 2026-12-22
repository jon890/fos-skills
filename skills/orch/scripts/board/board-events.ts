// 보드에 반영 안 된 머지, worker 보고, 배포 사건을 보인다. 판정은 lib/board/board-events.ts 가 소유한다. 읽기만 한다.
// 사용법: orch board events [--json] [--repo DIR] [--board FILE] [--run RUN]
// 출력: 사건마다 `BOARD-EVENT <항목> <종류> <사건> → <고칠 명령>`, 최근 사건이 위다. 없으면 BOARD-EVENTS-NONE. --json 은 사건 목록 JSON 이다.
// --run 이 없으면 worker 보고는 보지 않는다(진입점이 지금 Run 을 채운다). 종료 코드: 0 성공, 1 읽기 실패, 2 사용법 오류.
import { parseArgs } from "node:util"
import { boardHelp } from "../lib/help/board.ts"
import { unreflectedEvents } from "../lib/board/board-events.ts"
import { completionMessages } from "../loop/completion-watch.ts"

const USAGE = "사용법: orch board events [--json] [--repo <폴더>] [--board <파일>] [--run <Run>]"

function main(argv: string[]): number {
  let values
  try {
    values = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        json: { type: "boolean" },
        repo: { type: "string" },
        board: { type: "string" },
        run: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\n${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    console.log(boardHelp("events", []))
    return 0
  }
  const run = values.run
  let found
  try {
    found = unreflectedEvents(values.repo ?? process.cwd(), { board: values.board, messages: run ? () => completionMessages(run) : undefined, onError: (text) => process.stderr.write(`${text}\n`) })
  } catch (e) {
    process.stderr.write(`사건을 읽지 못했다: ${(e as Error).message}\n`)
    return 1
  }
  if (values.json) {
    console.log(JSON.stringify(found))
    return 0
  }
  console.log(found.length ? found.map((event) => `BOARD-EVENT ${event.item} ${event.kind} ${event.text} → ${event.fix}`).join("\n") : "BOARD-EVENTS-NONE")
  return 0
}

process.exitCode = main(process.argv.slice(2))
