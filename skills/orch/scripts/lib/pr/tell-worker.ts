// 브랜치의 워크트리에 붙은 살아 있는 worker 에게 글 하나를 보내는 한 벌이다. 머지 큐가 worker 가 고쳐야 하는 보류를 알릴 때 쓴다.
// 상주 루프는 여러 Run 의 worker 행을 틱 안에서 한 번만 읽으므로 자기 찾기(loop/steps/shared.ts 의 ownerOf)를 쓴다.
// 프로세스를 띄우지 않고 send-to-worker 함수(sendToWorker)로 보낸다.
// send-to-worker 의 0 만 보낸 것이다. 1(메인 가드의 거절이나 보내기 준비의 실패)과 6(한도 화면이나 선택 창)은 보내기 전에 멈춘 것이라 보내지 못한 것이다.
// 갔는지 모르는 것(unknown)은 conflicts.ts 의 lostReason 이 가린다. 글을 넣는 Orca 명령이 시간을 넘겼거나 이미 반영됐을 수 있다고 답한 것(4), Orca 가 받았지만 메시지 id 나 응답을 읽지 못한 것(5 의 일부), 보내기 전체가 제한 시간을 넘긴 것이다. 글을 넣기 전에 제한 시간이 끝났으면(unsent) 보내지 못한 것이다. 이미 갔을 수 있어 undelivered 를 내지 않는다. 바로 대신 전하면 같은 지시가 두 번 가므로, 부르는 쪽은 worker 화면을 먼저 확인하라고 알린다.
// 여기서는 다시 보내지 않는다. 받을 worker 가 있는데 보내지 못했으면 undelivered 를 함께 내고, 부르는 쪽이 코디네이터에게 대신 전하라고 알린다.

import { lostReason, SEND_MS } from "./conflicts.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"
import { LIVE_DISPATCH, workerFor, workerRows, worktreePaths } from "../worker/workers.ts"

export async function tellBranchWorker(repo: string, branch: string, run: string, body: string): Promise<{ sent: string } | { skipped: string; undelivered?: true; unknown?: true }> {
  const path = worktreePaths(repo).get(branch)
  if (!path) return { skipped: "워크트리 없음" }
  const rows = workerRows(run)
  if (!rows.ok) return { skipped: `worker 목록을 읽지 못했다: ${rows.error.replaceAll("\n", " ")}` }
  const row = workerFor(rows.rows, path)
  if (!row || !LIVE_DISPATCH.has(String(row.dispatchStatus))) return { skipped: "살아 있는 dispatch 없음" }
  const dispatch = String(row.dispatchId)
  const sent = await sendToWorker(["--dispatch", dispatch, "--body", body, "--no-reply", "--run", run], { cwd: repo, timeoutMs: SEND_MS })
  if (sent.code === 0) return { sent: dispatch }
  const lost = lostReason(sent)
  if (lost !== null) return { skipped: `${dispatch} 에 갔는지 모른다(${lost})`, unknown: true }
  return { skipped: `${dispatch} 에 보내지 못했다(send-to-worker 종료 코드 ${sent.code})`, undelivered: true }
}
