// orch worker wait-list / wait-drop 의 진입점이다. 대기 목록은 lib/launch/launch-queue.ts 가 소유한다.
import { parseArgs } from "node:util"
import { mainCheckout } from "../lib/git.ts"
import { swapText } from "../lib/cloud/records.ts"
import { waitingForFolder, FOLDER_WAIT_REASON } from "../lib/layout/folder-wait.ts"
import { folderBlocks, dropLaunchWait, heldText, launchWaits } from "../lib/launch/launch-queue.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { WAIT_DROP, WAIT_LIST } from "../lib/help/worker.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { withRepoReads } from "../lib/machine/work-repo.ts"

export async function main([command, ...args]: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { ...MAIN_GUARD_OPTIONS, repo: { type: "string" }, id: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" } },
  })
  const repo = mainCheckout(values.repo ?? process.cwd())
  if (values.help) {
    console.log(renderHelp(command === "drop" ? WAIT_DROP : WAIT_LIST))
    return 0
  }
  if (command === "list") {
    const rows = launchWaits(repo)
    const moving = waitingForFolder(repo)
    if (values.json)
      console.log(
        JSON.stringify(
          rows.map((row) => {
            const { folderNew: _internal, ...shown } = row
            return folderBlocks(row, moving) ? { ...shown, folderWait: FOLDER_WAIT_REASON } : shown
          }),
        ),
      )
    else
      for (const row of rows) {
        const cloud = row.cloudOnly
          ? ` 클라우드에서만 시작: ${row.cloudBlocked ?? "상주 루프를 기다림"}`
          : row.cloudFirst
            ? " 클라우드에서 먼저 시작하려고 상주 루프를 기다림"
            : row.cloudReturned
              ? ` 맥에서만 띄움: ${row.cloudReturned}`
              : row.cloudBlocked
                ? ` 클라우드에서도 시작하지 못함: ${row.cloudBlocked}`
                : ""
        console.log(
          `${row.id} ${new Date(row.registeredAt).toISOString()} ${row.command} ${row.spec ?? row.args.join(" ")}${folderBlocks(row, moving) ? ` ${FOLDER_WAIT_REASON}` : ""}${row.held ? ` 붙잡음: ${heldText(repo, row)}` : ""}${row.prHold ? ` 열린 PR 이 줄기를 기다림: ${row.prHold}` : ""}${row.prHold && row.cloudFirst ? "" : cloud}${row.cloudSwap ? ` 클라우드에서 시작할 모델: ${swapText(row.cloudSwap)}` : ""}`,
        )
      }
    return 0
  }
  if (command !== "drop" || !values.id) throw new Error(usageLine(WAIT_DROP))
  const guard = guardWrite(repo, "worker wait-drop", values["not-main"])
  if (guard.code !== 0) return guard.code
  if (!(await dropLaunchWait(repo, values.id))) {
    console.error(`대기 중인 항목을 찾지 못했다: ${values.id}`)
    return 1
  }
  console.log(`LAUNCH-WAIT-DROPPED ${values.id}`)
  return 0
}

// 테스트는 main 을 같은 프로세스에서 부른다. 불러오기만 해서는 돌지 않는다
if (import.meta.main)
  withRepoReads(() => main(process.argv.slice(2))).then(
    (code) => {
      process.exitCode = code
    },
    (error: Error) => {
      console.error(`launch-queue: ${error.message}`)
      process.exitCode = 1
    },
  )
