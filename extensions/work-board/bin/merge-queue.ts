// 사용법: merge-queue.ts --repo DIR [--prs JSON]
// orch 가 돌려준 보드용 머지 큐 상태를 stdout 에 JSON 한 줄로 낸다.
//     --prs  창이 이미 읽은 열린 PR 의 [{"number", "branch", "head"}]. 주면 출력에 독립 검증 판정 verifications 를 더한다(board-verifications.ts).
//            창이 프로세스를 하나 더 띄우지 않게 이 명령이 함께 낸다
// 종료 코드: 0 출력, 1 예기치 못한 오류, 2 사용법 오류

import { parseArgs } from "node:util"
import { readBoardMergeQueue } from "../../../skills/orch/scripts/lib/board-queries/board-merge-queue.ts"
import { readBoardVerifications, type BoardPull } from "../../../skills/orch/scripts/lib/board-queries/board-verifications.ts"

const USAGE = "사용법: merge-queue.ts --repo DIR [--prs JSON]"

function pullsArgument(text: string): BoardPull[] {
  const rows: unknown = JSON.parse(text)
  const pull = (row: unknown): row is BoardPull => {
    const { number, branch, head } = (row ?? {}) as Partial<BoardPull>
    return Number.isSafeInteger(number) && typeof branch === "string" && typeof head === "string"
  }
  if (!Array.isArray(rows) || !rows.every(pull)) throw new Error("PR 마다 number, branch, head 가 있어야 한다")
  return rows
}

// 테스트는 main 을 함수로 부른다
export function main(argv: string[]): number {
  let values
  try {
    ;({ values } = parseArgs({ args: argv, options: { repo: { type: "string" }, prs: { type: "string" }, help: { type: "boolean", short: "h" } }, allowPositionals: false }))
  } catch (e) {
    process.stderr.write(`${USAGE}\nmerge-queue: ${(e as Error).message}\n`)
    return 2
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!values.repo) {
    process.stderr.write(`${USAGE}\nmerge-queue: --repo 가 필요하다\n`)
    return 2
  }
  let pulls: BoardPull[] | null
  try {
    pulls = values.prs === undefined ? null : pullsArgument(values.prs)
  } catch (e) {
    process.stderr.write(`${USAGE}\nmerge-queue: --prs 를 읽지 못했다: ${(e as Error).message}\n`)
    return 2
  }
  const view = readBoardMergeQueue(values.repo)
  process.stdout.write(`${JSON.stringify(pulls ? { ...view, verifications: readBoardVerifications(values.repo, pulls) } : view)}\n`)
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`merge-queue: ${(e as Error)?.stack ?? String(e)}\n`)
    process.exitCode = 1
  }
}
