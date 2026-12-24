// 머지 알림: 열린 PR 을 읽은 틱에만 돈다. 앞 틱의 ci(loop.json)에 있었는데 이번 틱의 내 열린 PR 에 없는 PR 마다 gh pr view 로 상태를 읽는다.
//     MERGED 이고 그 브랜치의 워크트리에 살아 있는 dispatch(shared.ts 머리 주석의 「worker 찾기」)가 있으면 send-to-worker --no-reply 로
//     `PR #<N> 이 MERGED 됐다(머지 커밋 <SHA>). … 머지 뒤 할 일이 없으면 worker_done 을 보내고 끝낸다` 를 보낸다(core/merge-notice.ts). 로그에 `MERGED-NOTIFY #<N> <dispatch> 종료 코드 <n>` 을 쓴다.
//     머지 알림을 받지 못한 worker 의 dispatch 가 열린 채 남아 정리가 그 워크트리를 「살아 있는 worker」 로 건너뛰었다(2026-11-02 #945, #288).
//     마무리(finish-pr)가 돈 PR(lib/queue/finish-marks.ts)은 마무리가 같은 알림을 보내므로 보지 않는다. 판정한 PR 은 결과와 함께
//     state/merged-notified.json 에 적어 다시 보지 않는다. 처음 보내다 실패한 것도 적는다. 머지 없이 닫혔다가 다시 열린 PR 의 기록은 지워 다시 본다.
//     worker 가 한도 화면이나 선택 창에 있어 보내지 않았으면(종료 코드 6) `WAITING` 으로 적고, 보내거나 dispatch 가 끝날 때까지 틱마다 다시 본다. 다시 보내다 전송 오류(5)나 시간 초과(124)가 나도 `WAITING` 을 둔다.
//     목록에서 빠졌는데 상태가 OPEN 이면 둘 가운데 하나가 묵은 답이다. 판정하지 않고 `WAITING OPEN <처음 본 시각>` 으로 적어 틱마다 다시 본다.
//     상대 인스턴스로 담당이 넘어간 PR 처럼 계속 OPEN 일 수 있으므로, 처음 본 때부터 OPEN_WAIT_MS 가 지나면 `OPEN` 으로 적고 그만 본다. 목록에 다시 나오면 이 기록을 지운다.
//     닫힌 PR 은 다음 틱의 ci 에 없으므로, PR 이나 worker 목록을 읽지 못했거나 워크트리 목록이 비었으면(git 이 실패한 것일 수 있다) `WAITING` 으로 적어 다음 틱에 다시 보고
//     errors 의 merged@<주 Run> 에 이유를 둔다(errors.ts 머리 주석의 「오류 줄 억제」)

import { isObject } from "../../core/json.ts"
import { mergeNotice } from "../../core/merge-notice.ts"
import { SEND_MS } from "../../lib/pr/conflicts.ts"
import { finishStarted } from "../../lib/queue/finish-marks.ts"
import { github, jsonResult } from "../../lib/github/port.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { LIVE_DISPATCH, worktreePaths } from "../../lib/worker/workers.ts"
import type { Context, StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { parseMergedNotified } from "./merged-notified.schema.ts"
import { ciEntries, type CiEntry } from "../../core/loop.schema.ts"
import { iso, log, oneLine, ownerOf, relay } from "./shared.ts"
import type { Lookup, OwnPr } from "./shared.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"

// 보내지 못해 다음 틱에 다시 볼 PR 의 기록 머리
const WAITING = "WAITING"
// 목록에서 빠진 PR 이 OPEN 으로 읽힌 기록. 뒤의 시각은 처음 본 때라 기다리는 동안 고쳐 쓰지 않는다
const WAITING_OPEN = `${WAITING} OPEN`
// OPEN 을 다시 보는 한도. 틱 간격은 설정마다 달라 횟수가 아니라 시간으로 잰다
const OPEN_WAIT_MS = 60 * 60_000

// 머리 주석의 「머지 알림」. 오류가 있으면 이유를 `; ` 로 이어 내고, 없으면 null 이다
async function tellMerged(ctx: Context, mine: OwnPr[], previous: Record<string, CiEntry>, lookup: Lookup): Promise<string | null> {
  const open = new Set(mine.map((pr) => String(pr.number)))
  const file = stateFile(ctx.repo, "merged-notified.json")
  const seen = parseMergedNotified(jsonOf(file))
  const waits = (n: string) => String(seen[n] ?? "").startsWith(WAITING)
  const waitsOpen = (n: string) => String(seen[n] ?? "").startsWith(`${WAITING_OPEN} `)
  // 다시 열린 PR 은 닫혔을 때의 판정과 OPEN 을 기다리던 기록을 지운다. 남겨 두면 뒤에 머지돼도 이미 본 PR 로 건너뛴다.
  // 머지된 PR 은 다시 열 수 없으므로, 열린 목록에 보여도 묵은 목록이다. 그 기록을 지우면 머지를 두 번 알린다
  const reopened = [...open].filter((n) => Object.hasOwn(seen, n) && (!waits(n) || waitsOpen(n)) && !String(seen[n]).startsWith("MERGED"))
  for (const n of reopened) delete seen[n]
  if (reopened.length > 0) saveText(file, `${JSON.stringify(seen)}\n`)
  const gone = [...new Set([...Object.keys(previous), ...Object.keys(seen).filter(waits)])].filter((n) => !open.has(n) && !finishStarted(ctx.repo, n))
  if (gone.length === 0 || !lookup.runs.some((entry) => entry.run)) return null
  const errors: string[] = []
  let changed = false
  const note = (n: string, value: string) => {
    seen[n] = `${value} ${iso()}`
    changed = true
  }
  for (const n of gone) {
    if (Object.hasOwn(seen, n) && !waits(n)) continue
    const got = jsonResult<Record<string, unknown>>(github().pulls.viewJson(n, "state,headRefName,mergeCommit", { cwd: ctx.repo }))
    if (!got.ok || !isObject(got.data)) {
      note(n, `${WAITING} PR 조회`)
      errors.push(`#${n}: ${got.ok ? "PR 을 읽지 못했다" : oneLine(got.error)}`)
      continue
    }
    const data = got.data
    if (data.state === "OPEN") {
      if (!waitsOpen(n)) note(n, WAITING_OPEN)
      // 시각을 읽지 못하면 끝없이 기다리지 않게 그만 본다
      else if (!(Date.now() - Date.parse(String(seen[n]).slice(WAITING_OPEN.length + 1)) < OPEN_WAIT_MS)) note(n, "OPEN")
      continue
    }
    if (data.state !== "MERGED") {
      note(n, String(data.state))
      continue
    }
    lookup.paths ??= worktreePaths(ctx.repo)
    // 워크트리 목록이 통째로 비었으면 git 이 실패한 것일 수 있어 worker 가 끝났다고 보지 않고 다음 틱에 다시 본다
    if (lookup.paths.size === 0) {
      note(n, `${WAITING} 워크트리 목록`)
      errors.push(`#${n}: 워크트리 목록을 읽지 못했다`)
      continue
    }
    const path = lookup.paths.get(String(data.headRefName ?? ""))
    const owner = path ? ownerOf(path, lookup) : { ok: true as const, found: null }
    if (!owner.ok) {
      note(n, `${WAITING} worker 목록`)
      errors.push(`#${n}: worker 목록을 읽지 못했다`)
      continue
    }
    const found = owner.found
    if (!found || !found.run || !LIVE_DISPATCH.has(String(found.row.dispatchStatus))) {
      note(n, "MERGED 살아 있는 dispatch 없음")
      continue
    }
    const dispatch = String(found.row.dispatchId)
    const commit = isObject(data.mergeCommit) ? String(data.mergeCommit.oid ?? "") : ""
    const body = mergeNotice(n, commit)
    const sent = await sendToWorker(["--dispatch", dispatch, "--body", body, "--run", found.run, "--no-reply"], { cwd: ctx.repo, timeoutMs: SEND_MS })
    relay(sent)
    log(`MERGED-NOTIFY #${n} ${dispatch} 종료 코드 ${sent.code}`)
    if (sent.code === 6) {
      note(n, `${WAITING} ${dispatch}`)
      continue
    }
    // 처음 보내다 실패한 것은 적고 끝내 같은 PR 을 틱마다 다시 보내지 않는다. 막혀서 기다리던 알림은 전송 오류 한 번에 잃지 않게 계속 기다린다
    // OPEN 을 기다리던 PR 은 이번이 첫 전송이다. 시간 초과로 끝나도 실제로는 갔을 수 있어 되풀이하지 않는다
    const retry = waits(n) && !waitsOpen(n) && (sent.code === 5 || sent.code === 124)
    note(n, retry ? `${WAITING} ${dispatch} 종료 코드 ${sent.code}` : `MERGED ${dispatch} 종료 코드 ${sent.code}`)
    if (sent.code !== 0 && sent.code !== 4) errors.push(`#${n}: ${dispatch} 에 머지를 알리지 못했다(종료 코드 ${sent.code})`)
  }
  if (changed) {
    saveText(file, `${JSON.stringify(seen)}\n`)
  }
  return errors.length ? errors.join("; ") : null
}

export async function notifyMerged(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { loaded, lookup } = ctx
  const { prs } = state
  const { report, errors } = reporter(ctx)
  // 5-1. 머지 알림. 앞 틱에 본 내 열린 PR 이 닫혔으면 그 브랜치의 열린 dispatch 에 머지를 알린다
  if (prs.ok) {
    try {
      report("merged", await tellMerged(ctx, prs.mine, ciEntries(loaded?.ci), lookup))
    } catch (e) {
      report("merged", oneLine(e))
    }
  }
  return { errors }
}
