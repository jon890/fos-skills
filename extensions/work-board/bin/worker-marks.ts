// 보드 창(hooks/register.js)이 worker 줄에 붙일 멈춤 판정을 낸다. 읽기만 한다.
// 창은 $.process.run 으로 이 명령을 불러 JSON 을 받는다. 설정과 파일은 명령 쪽에서 읽는다.
//
// worker 상태는 orch 가 소유한다. 이 명령은 work-board 창에 줄 결과를 만들 때 상주 루프와 같은 판정 함수를 쓴다.
// 판정 규칙은 skills/orch/scripts/lib/advance/movement.ts 머리 주석이 소유한다(docs/features/board/board-decision-box/spec.md 의 D11).
//
// 사용법:
//     worker-marks.ts --repo DIR [--run ID] [--workers JSON] [--asking ID]... [--merging ID]... [--questions-unknown]
//
//     --repo               설정(pipeline.idle_min, pipeline.idle_exited)과 루프 기록(store/loop/movement.json)을 읽을 저장소(주 checkout)
//     --run                worker 목록을 읽을 Run. 없으면 workers 는 빈 목록이고 settings 만 낸다
//     --workers            부르는 쪽이 이미 읽은 살아 있는 worker 행의 JSON 배열(board-worker-list.ts 의 OpenRow). 주면 목록을 다시 읽지 않는다
//     --asking             답을 기다리는 질문을 보낸 dispatch id 나 터미널 handle. 여러 번 준다
//     --merging            CI 를 통과해 머지를 기다리는 dispatch id. 여러 번 준다
//     --questions-unknown  질문을 읽지 못했다. 모든 worker 를 기다리는 것으로 본다
//
// 기다리는 이유는 orch-loop.ts 의 watchMovement 안 waitingOf 와 같은 순서와 문구다. 질문은 부르는 쪽(보드)이 이미 읽은 것을 받는다.
// 화면 변화는 루프가 적은 movement.json 의 screens 를 읽기만 한다. 루프가 없으면 파일 수정 시각과 커밋 시각만 본다.
//
// 출력(stdout 한 줄 JSON):
//     {"settings": {"idleMin": n, "exited": b}, "workers": [WorkerMark...], "error": null | "<worker 목록을 읽지 못한 이유>"}
//     WorkerMark = {"dispatch", "terminal", "worktree", "reason": "idle"|"exited"|null, "idleMin": n|null,
//                   "movedAt": ms|null, "workedAt": ms|null, "waiting": string|null}
//     movedAt 은 판정에 쓴 마지막 움직임(파일, 커밋, 화면)이다. workedAt 은 파일과 커밋만의 마지막 시각이다.
//     보드는 오류 알림 뒤에 움직였는지를 workedAt 으로 본다. 오류 알림 자체가 화면을 바꾸기 때문이다
//
// 종료 코드: 0 냈다(worker 목록을 못 읽어도 error 에 이유를 두고 0), 1 예기치 못한 오류, 2 사용법이나 설정 오류(stderr 에 이유)

import { parseArgs } from "node:util"
import { readBoardWorkerMarks } from "../../../skills/orch/scripts/lib/board-queries/board-worker-marks.ts"

const USAGE = "사용법: worker-marks.ts --repo DIR [--run ID] [--workers JSON] [--asking ID]... [--merging ID]... [--questions-unknown]"

// 테스트가 같은 프로세스에서 부를 수 있게 출력을 받는다. 반환은 종료 코드다
export type MarksIo = { stdout(text: string): void; stderr(text: string): void }
const processIo: MarksIo = {
  stdout: (text) => {
    process.stdout.write(text)
  },
  stderr: (text) => {
    process.stderr.write(text)
  },
}

function workerArgument(text: string): Record<string, unknown>[] {
  const rows: unknown = JSON.parse(text)
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("객체의 배열이 아니다")
  return rows
}

export function main(argv: string[], io: MarksIo = processIo): number {
  const options = {
    repo: { type: "string" },
    run: { type: "string" },
    workers: { type: "string" },
    asking: { type: "string", multiple: true },
    merging: { type: "string", multiple: true },
    "questions-unknown": { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  } as const
  let values
  try {
    ;({ values } = parseArgs({ args: argv, options, allowPositionals: false }))
  } catch (e) {
    io.stderr(`${USAGE}\nworker-marks: ${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    io.stdout(`${USAGE}\n`)
    return 0
  }
  if (!values.repo) {
    io.stderr(`${USAGE}\nworker-marks: --repo 가 필요하다\n`)
    return 2
  }
  let workers: Record<string, unknown>[] | undefined
  try {
    workers = values.workers === undefined ? undefined : workerArgument(values.workers)
  } catch (e) {
    io.stderr(`${USAGE}\nworker-marks: --workers 를 읽지 못했다: ${(e as Error).message}\n`)
    return 2
  }
  const result = readBoardWorkerMarks({
    repo: values.repo,
    run: values.run,
    workers,
    asking: values.asking,
    merging: values.merging,
    questionsUnknown: values["questions-unknown"],
  })
  if (!result.ok) {
    io.stderr(`worker-marks: ${result.error}\n`)
    return 2
  }
  io.stdout(`${JSON.stringify(result.view)}\n`)
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`worker-marks: ${(e as Error)?.stack ?? String(e)}\n`)
    process.exitCode = 1
  }
}
