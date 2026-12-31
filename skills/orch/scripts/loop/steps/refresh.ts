// 최신화(이유는 docs/features/merge/merge-readiness/flow.md 의 「최신화를 미리 거는 이유」): pipeline.refresh_slots 가 1 이상이고 열린 PR 을 읽은 틱에만 돈다. 머지 큐가 차례가 온 PR 에 할 update-branch 를 미리,
//     PR 마다 따로 걸어 뒤처진 PR 의 CI 가 함께 돌게 한다. 머지는 지금처럼 머지 큐가 하나씩 한다. 판정과 설정은 lib/queue/refresh.ts 가 소유한다.
//     충돌 찾기가 실패한 틱은 건너뛰고 errors.refresh 를 그대로 둔다. 내 열린 PR 이 없으면 git fetch 없이 끝낸다.
//     queue.require_up_to_date 가 false 면 아무것도 하지 않고 `WATCH-ERROR refresh: pipeline.refresh_slots 를 켰지만 …` 을 낸다.
//     기록은 state/refresh.json 이다(lib/queue/refresh.ts 의 「기록」). 이번 틱의 내 열린 PR 이 아닌 PR 의 항목은 지운다.
//     갔는지 모른다고 아직 알리지 못한 항목(아래 5 의 unsure)은 PR 이 닫혔어도 알릴 때까지 남긴다.
//     자리: 기록 가운데 lib/queue/refresh.ts 의 inFlight 가 참인 것의 수가 쓴 자리다. 이번 틱에 건 것도 더한다.
//     대상은 내 열린 PR 가운데 번호 순으로, draft 가 아니고 base 가 기준 브랜치(충돌 처리와 같다)이고 충돌하지 않는 같은 저장소의 PR 이다.
//     충돌 찾기가 읽은 HEAD 와 열린 PR 조회의 HEAD 가 다르면 이 틱에는 넘어간다. PR 마다 아래를 차례로 보고, 처음 걸린 곳에서 그 PR 을 넘긴다.
//     1. 기록에 그 PR 의 같은 base SHA 가 있으면 넘어간다. 같은 (PR, base SHA) 에는 두 번 걸지 않는다
//     2. lib/queue/refresh.ts 의 forkFiles 와 verdict 로 판정한다. 최신이거나 머지 큐가 바로 머지할 PR 은 조용히 넘어간다
//     3. 아래는 `REFRESH-WAIT #<PR> <이유>(<판정 이유>)` 를 로그에 쓰고 넘어간다.
//        묶음 기록에 적힌 HEAD(lib/queue/batch-guard.ts)면 `묶음 <id> 에 적힌 HEAD 다`. HEAD 가 바뀌면 묶음에서 빠지고 다시 묶어야 하기 때문이다.
//        묶음 기록을 읽지 못하면 어느 PR 이 묶였는지 몰라 아무 PR 도 최신화하지 않고 그 까닭을 오류 이유로 둔다. 건드리기 직전에 한 번 더 본다.
//        머지 큐가 before-merge 의 base 합치기 요청 한도로 보류한 HEAD(state/hook-update-limit.json, lib/queue/hook-update-limit.ts)면
//        `base 합치기 요청 한도로 보류했다`. update-branch 도 worker 합치기 지시도 하지 않는다. 한도는 사람이 볼 신호라 루프가 합쳐
//        CI 를 다시 돌리지 않는다. 그 브랜치에 새 커밋이 push 되어 HEAD 가 다르면 지금처럼 판정한다.
//        도는 머지 큐(명령줄에 `merge_queue.` 가 든 프로세스의
//        차례 기록)의 차례 PR 이면 `머지 큐의 차례다`. 큐 밖에서 HEAD 가 바뀌면 그 PR 이 STOP 으로 멈추기 때문이다.
//        이번 틱의 CI 가 그 HEAD 에서 passed 가 아니면 `CI <상태 또는 없음>`. 도는 CI 를 끊거나 실패를 덮지 않으려는 것이다.
//        상태는 필수 체크만으로 정한 것(CI 항목의 required, 없으면 state)이다. 필수가 아닌 리뷰 봇이 실패해도 최신화를 미루지 않는다.
//        queue.auto_review.review_checks 가 있으면 그 체크가 그 HEAD 에서 아직 돌 때도 기다린다(core/review-checks.ts 의 reviewRunning)
//        `리뷰 체크 <체크> 이 끝나지 않았다`. 끝나기 전에 HEAD 를 옮기면 그 리뷰 결과를 버리게 된다.
//        lib/queue/refresh.ts 의 aheadInQueue 가 큐의 앞 PR 을 내면 `머지 큐의 앞 PR #<번호> 이 머지된 뒤 최신화한다`.
//        쓴 자리가 refresh_slots 이상이면 `최신화 자리 <쓴 수>/<상한> 가 찼다`. 부르기 직전에 차례 기록을 다시 읽어 차례 PR 이 되었으면 차례다
//        update 로 판정한 PR 만 updateBranch 를 부르기 바로 앞에서 이 PC 의 워크트리를 본다(lib/pr/local-work.ts 의 localWorkHold).
//        PR 에 없는 커밋이나 추적 파일의 변경이 있으면 `로컬 워크트리에 …가 있다`, 읽지 못하면 그 오류가 이유다. 합치면 worker 의 push 가 거절된다.
//        기록하지 않아 push 되거나 변경이 없어지면 다음 틱이 다시 판정한다. worker 로 판정한 PR 은 worker 가 제 워크트리에서 합치므로 보지 않는다
//     4. update: lib/github/gh.ts 의 updateBranch(이유 refresh, expected_head_sha 는 판정한 HEAD)를 부른다. 성공하면 기록의 value 가 updated 이고
//        `REFRESH #<PR> update-branch base <브랜치>(<SHA 앞 8자리>) HEAD <앞 8자리>: <판정 이유>` 를 로그에 쓴다.
//        실패하면 value 가 failed 이고 `#<PR> update-branch 실패: …` 를 오류 이유로 둔다. 같은 base 에는 다시 부르지 않는다
//     5. worker: 브랜치의 워크트리와 worker(shared.ts 머리 주석의 「worker 찾기」)가 살아 있는 dispatch 면 send-to-worker --dispatch <d> --body <글> --no-reply [--run <Run>] 으로
//        기준 브랜치를 합쳐 한 번 push 하고, 머지 전 검사 통과 뒤 준비됨을 보내라고 알린다.
//        보냈으면(0) value 가 dispatch 이고 `REFRESH-WORKER #<PR> <dispatch> 에 합치기를 보냈다…` 를 로그에 쓴다.
//        갔는지 모르면(lib/pr/conflicts.ts 의 lostReason) 두 번 보내지 않게 value 는 같게 두고 `… 에 합치기가 갔는지 모른다(<이유>)…` 를 쓴다.
//        코디네이터에게는 그 worker 의 Run 에 CONFLICT-STALLED 로 바로 알린다. 화면을 확인하라는 할 일이 같아 충돌 처리의 이름을 함께 쓴다(할 일은 lib/help/notices.ts).
//        오류 이유에 합치면 같은 틱의 GitHub 연결 오류와 함께 가려진다. 보낸 자리에서 value 를 `<dispatch> unsure <Run 또는 -> <이유>` 로 적고 알린 뒤 dispatch 만 남겨,
//        알리지 못했으면 다음 틱에 이 알림만 다시 보낸다. 그 Run 이 등록에서 빠졌으면 주 Run 에 보낸다.
//        기록을 쓰지 못한 항목은 루프가 들고 있어(lib/worker/told-notices.ts) 다음 틱에 다시 보내거나 다시 알리지 않고 기록만 다시 쓴다
//        워크트리나 살아 있는 dispatch 가 없거나 send-to-worker 가 3 이면 value 가 orphan 이고 `REFRESH-ORPHAN #<PR> <이유>: <판정 이유>` 를 로그에만 쓴다.
//        새 worker 는 띄우지 않는다. 2 면 그 틱의 최신화를 멈추고 `send-to-worker 사용법 오류`, 그 밖의 종료 코드(1 은 메인 가드의 거절처럼 보내기 전에 멈춘 것이다)와 worker 목록을 읽지 못한 것은
//        기록하지 않고 오류 이유로 둔다. 다음 틱이 다시 본다
//     공개 지식 PR(브랜치 knowledge-public/*)은 3 의 묶음 확인 뒤 나머지 대기 판정 전에 게시 모듈의 합치기 요청(requestBaseMerge)으로 넘기고 update 와 worker 를 하지 않는다.
//     충돌 처리(pr-conflict)와 메시지와 기록을 합치지 않는다. 충돌한 PR 은 충돌 찾기의 clean 에 없어 이 단계에 오지 않는다.
//     오류 이유는 `; ` 로 이어 errors 의 refresh 에 둔다(errors.ts 머리 주석의 「오류 줄 억제」)

import { preflight, protectedRuntime } from "../../lib/pr/guarded-write.ts"
import { WriteHeld } from "../../lib/queue/protection.ts"
import { isPublicBranch } from "../../core/knowledge-public.ts"
import { readyCommand } from "../../core/verification.ts"
import { requestBaseMerge } from "../../lib/records/knowledge-public-store.ts"
import { lostReason, SEND_MS } from "../../lib/pr/conflicts.ts"
import type { Found } from "../../lib/pr/conflicts.ts"
import { localWorkHold } from "../../lib/pr/local-work.ts"
import { reviewRunning } from "../../core/review-checks.ts"
import { reservedError, updateBranch, withGhReserveErrors } from "../../lib/github/gh.ts"
import { batchHold } from "../../lib/queue/batch-guard.ts"
import { readHookUpdateLimits, updateLimited } from "../../lib/queue/hook-update-limit.ts"
import { aheadInQueue, forkFiles, inFlight, readRefresh, refreshFile, verdict as refreshVerdict, writeRefresh } from "../../lib/queue/refresh.ts"
import type { ForkFiles } from "../../lib/queue/refresh.ts"
import { riskyUpdate } from "../../lib/queue/risky-update.ts"
import { LIVE_DISPATCH, worktreePaths } from "../../lib/worker/workers.ts"
import type { Context, StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { processes, queueTurns } from "./queue-turns.ts"
import { iso, log, oneLine, ownerOf, primaryRun, relay } from "./shared.ts"
import type { CiEntry } from "../../core/loop.schema.ts"
import { parseRefresh, type RefreshRecord, type RefreshRecords } from "../../core/refresh.schema.ts"
import { readTold, toldErrors } from "../../lib/worker/told-notices.ts"
import type { Lookup, OwnPr } from "./shared.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { sendToWorker } from "../../worker/send-to-worker.ts"

// 머리 주석의 「최신화」 3 의 리뷰 봇 기다리기. 기다릴 이유, 없으면 null 이다
function reviewWait(ctx: Context, pr: OwnPr): string | null {
  const running = ctx.autoMerge.review?.checks.find((check) => reviewRunning(pr.rollup, check))
  return running === undefined ? null : `리뷰 체크 ${running} 이 끝나지 않았다`
}

// 머리 주석의 「최신화」. 오류가 있으면 이유를 `; ` 로 이어 내고, 없으면 null 이다
async function refreshBehind(ctx: Context, mine: OwnPr[], ci: Record<string, CiEntry>, base: string, found: Found, lookup: Lookup, told: RefreshRecords): Promise<string | null> {
  const settings = ctx.refresh
  if (!settings.upToDate) return "pipeline.refresh_slots 를 켰지만 queue.require_up_to_date 가 false 라 머지 큐가 최신화하지 않는다. 최신화도 하지 않는다"
  const records = loadRecords(ctx, told)
  const byNumber = new Map(mine.map((pr) => [pr.number, pr]))
  // 아직 알리지 못한 것(tellUnsure)은 PR 이 닫혔어도 알릴 때까지 둔다
  for (const key of Object.keys(records)) if (!byNumber.has(Number(key)) && !UNSURE.test(records[key].value)) delete records[key]
  const ciOf = (pr: OwnPr) => {
    const entry = ci[String(pr.number)]
    return entry?.head === pr.head ? (entry.required ?? entry.state) : null
  }
  const now = Date.now()
  let used = Object.entries(records).filter(([key, record]) => {
    const pr = byNumber.get(Number(key))
    return pr ? inFlight(record, pr.head, ciOf(pr), now) : false
  }).length
  const listed = processes()
  if (!listed) {
    saveRecords(ctx, records, told)
    return "프로세스 목록을 읽지 못했다"
  }
  const turns = queueTurns(ctx.repo, listed)
  const queue = turns.flatMap((turn) => turn.prs)
  const fresh = new Map(found.clean.map((pr) => [pr.number, pr]))
  const changed = new Map<number, string[] | null>()
  const filesOf = (n: number): string[] | null => {
    if (!changed.has(n)) {
      const head = fresh.get(n)?.headRefOid
      const got = head ? forkFiles(ctx.repo, found.baseSha, head) : null
      changed.set(n, got?.ok ? got.files.pr : null)
    }
    return changed.get(n) ?? null
  }
  const errors = new Set<string>()
  const wait = (pr: OwnPr, why: string) => log(`REFRESH-WAIT #${pr.number} ${why}`)
  // 묶음에 든 HEAD 거나 묶음 기록을 읽지 못했으면 참이다
  const batched = (pr: OwnPr, why: string): boolean => {
    const hold = batchHold(ctx.repo, pr)
    if (hold?.unread) errors.add(hold.reason)
    else if (hold) wait(pr, `${hold.reason}(${why})`)
    return hold !== null
  }
  // 이번 틱의 결과는 저장할 때까지 told 에도 둔다. 저장하지 못해도 다음 틱이 worker 나 GitHub 에 다시 보내지 않는다
  const keep = (n: number, record: RefreshRecord) => {
    records[String(n)] = record
    told[String(n)] = { ...record }
  }
  const limits = readHookUpdateLimits(ctx.repo)
  for (const pr of [...mine].sort((a, b) => a.number - b.number)) {
    const seen = fresh.get(pr.number)
    // 충돌한 PR 과 다른 base 의 PR 은 충돌 찾기의 clean 에 없다. 충돌은 충돌 처리가 맡는다
    if (pr.draft || pr.base !== base || !seen || seen.isCrossRepository) continue
    if (seen.headRefOid !== pr.head) continue
    const record = records[String(pr.number)]
    if (record && record.base === found.baseSha) continue
    const got = forkFiles(ctx.repo, found.baseSha, pr.head)
    if (!got.ok) {
      errors.add(`#${pr.number} 의 변경을 읽지 못했다: ${oneLine(got.error)}`)
      continue
    }
    const files: ForkFiles = got.files
    const judged = refreshVerdict(files, settings)
    if (judged.action === "skip") continue
    if (batched(pr, judged.reason)) continue
    // 공개 지식 PR 은 update-branch 도 worker 합치기도 하지 않는다. 게시 모듈(lib/records/knowledge-public-publish.ts)에 합치기를 청한다
    const check = () => preflight({ cwd: ctx.repo, kind: "update", number: pr.number, branch: pr.branch, repo: { host: pr.host, slug: pr.slug }, oid: pr.head })
    try {
      check()
    } catch (error) {
      if (!(error instanceof WriteHeld)) throw error
      wait(pr, error.message)
      continue
    }
    if (isPublicBranch(pr.branch)) {
      if (requestBaseMerge(ctx.repo, pr.branch) === "requested") log(`REFRESH-PUBLIC #${pr.number} 게시 모듈에 기준 브랜치 합치기를 청했다(${judged.reason})`)
      continue
    }
    if (updateLimited(limits, pr.number, pr.head)) {
      wait(pr, `base 합치기 요청 한도로 보류했다(${judged.reason})`)
      continue
    }
    if (turns.some((turn) => turn.pr === pr.number)) {
      wait(pr, `머지 큐의 차례다(${judged.reason})`)
      continue
    }
    const state = ciOf(pr)
    if (state !== "passed") {
      wait(pr, `CI ${state ?? "없음"}(${judged.reason})`)
      continue
    }
    const reviewing = reviewWait(ctx, pr)
    if (reviewing !== null) {
      wait(pr, `${reviewing}(${judged.reason})`)
      continue
    }
    // queue.up_to_date_when 이 risky 면 위험한 PR 만 최신화한다. 머지 큐와 같은 판정이다
    if (settings.when === "risky") {
      let risk: string | null
      try {
        risk = await withGhReserveErrors(() => riskyUpdate({ repo: ctx.repo, ...pr, cross: false }, found.baseSha, { allowNoChecks: ctx.allowNoChecks }))
      } catch (error) {
        // 라벨을 읽지 못하면 위험한 것으로 보고 최신화한다. 다른 서비스의 몫을 남기려고 쉰 것이면 읽지 않은 것이라 다음 틱에 다시 본다
        if (!reservedError(error)) throw error
        wait(pr, `${error.message}(${judged.reason})`)
        continue
      }
      if (risk === null) continue
      judged.reason = risk
    }
    const ahead = aheadInQueue(pr.number, files, queue, filesOf, settings)
    if (ahead !== null) {
      wait(pr, `머지 큐의 앞 PR #${ahead} 이 머지된 뒤 최신화한다(${judged.reason})`)
      continue
    }
    if (used >= settings.slots) {
      wait(pr, `최신화 자리 ${used}/${settings.slots} 가 찼다(${judged.reason})`)
      continue
    }
    // 판정하는 사이 큐가 이 PR 차례로 넘어왔을 수 있다. 차례 기록만 다시 읽는다
    if (queueTurns(ctx.repo, listed).some((turn) => turn.pr === pr.number)) {
      wait(pr, `머지 큐의 차례다(${judged.reason})`)
      continue
    }
    if (batched(pr, judged.reason)) continue
    const at = iso()
    if (judged.action === "update") {
      const local = localWorkHold(ctx.repo, pr.branch, pr.head)
      if (local !== null) {
        wait(pr, `${local}(${judged.reason})`)
        continue
      }
      let done
      try {
        check()
        done = updateBranch(pr.slug, { number: pr.number, isDraft: pr.draft }, "refresh", { host: pr.host, expectedHead: pr.head })
      } catch (error) {
        if (!(error instanceof WriteHeld)) throw error
        wait(pr, error.message)
        continue
      }
      if (done.code === 0) {
        keep(pr.number, { base: found.baseSha, from: pr.head, at, action: "update", value: "updated" })
        used += 1
        log(`REFRESH #${pr.number} update-branch base ${base}(${found.baseSha.slice(0, 8)}) HEAD ${pr.head.slice(0, 8)}: ${judged.reason}`)
      } else {
        keep(pr.number, { base: found.baseSha, from: pr.head, at, action: "update", value: "failed" })
        errors.add(`#${pr.number} update-branch 실패: ${oneLine(done.stderr || done.stdout || `종료 코드 ${done.code}`)}`)
      }
      continue
    }
    if (protectedRuntime()) {
      wait(pr, "격리된 작업자 발송 확인 필요")
      continue
    }
    const sent = await tellRefresh(ctx, pr, base, found.baseSha, judged.reason, lookup)
    if (sent.usage) {
      errors.add("send-to-worker 사용법 오류")
      break
    }
    if (sent.error) {
      errors.add(sent.error)
      continue
    }
    keep(pr.number, { base: found.baseSha, from: pr.head, at, action: "worker", value: sent.value })
    if (sent.value === "orphan") {
      log(`REFRESH-ORPHAN #${pr.number} ${sent.why}: ${judged.reason}`)
    } else {
      used += 1
      log(`REFRESH-WORKER #${pr.number} ${sent.value} 에 ${sent.why || "합치기를 보냈다"}: ${judged.reason}`)
      if (sent.lost) {
        records[String(pr.number)].value = `${sent.value} unsure ${sent.run ?? "-"} ${sent.lost}`
        // 이 틱이 중간에 끝나도 worker 에게 다시 보내지 않게 바로 적는다
        try {
          saveRecords(ctx, records, told)
        } catch (e) {
          errors.add(`refresh.json 을 쓰지 못했다: ${oneLine(e)}`)
          // 파일에 없어도 틱 끝의 tellUnsure 와 다음 틱이 보게 한다
          told[String(pr.number)] = { ...records[String(pr.number)] }
        }
      }
    }
  }
  try {
    saveRecords(ctx, records, told)
  } catch (e) {
    errors.add(`refresh.json 을 쓰지 못했다: ${oneLine(e)}`)
  }
  return errors.size > 0 ? [...errors].join("; ") : null
}

// 최신화에 worker 판단이 필요한 PR 의 살아 있는 dispatch 에 base 합치기를 보낸다(머리 주석의 「최신화」).
// value 는 보냈거나 갔을 수 있는 dispatch 이거나 orphan(worker 없음)이다. lost 는 갔는지 모르는 까닭이고 run 은 그것을 알릴 Run 이다. error 면 기록하지 않고 다음 틱이 다시 본다
async function tellRefresh(
  ctx: Context,
  pr: OwnPr,
  base: string,
  baseSha: string,
  reason: string,
  lookup: Lookup,
): Promise<{ usage?: true; error?: string; lost?: string; run?: string | null; value: string; why: string }> {
  lookup.paths ??= worktreePaths(ctx.repo)
  const path = lookup.paths.get(pr.branch)
  if (!path) return { value: "orphan", why: "워크트리 없음" }
  const owner = ownerOf(path, lookup)
  if (!owner.ok) return { error: `worker 목록을 읽지 못했다: ${oneLine(owner.error)}`, value: "", why: "" }
  const row = owner.found?.row
  if (!row || !LIVE_DISPATCH.has(String(row.dispatchStatus))) return { value: "orphan", why: "살아 있는 dispatch 없음" }
  const dispatch = String(row.dispatchId)
  const body =
    `PR #${pr.number} 이 base ${base}(${baseSha.slice(0, 8)}) 에 뒤처졌다. ${reason}. ` +
    `origin/${base} 를 합쳐 검증하고 한 번 push 한다. 머지 전 검사가 통과하면 ${readyCommand(pr.number)} 로 알린다.`
  const args = ["--dispatch", dispatch, "--body", body, "--no-reply"]
  if (owner.found?.run) args.push("--run", owner.found.run)
  const sent = await sendToWorker(args, { cwd: ctx.repo, timeoutMs: SEND_MS })
  relay(sent)
  if (sent.code === 2) return { usage: true, value: "", why: "" }
  if (sent.code === 3) return { value: "orphan", why: `${dispatch} 에 보낼 수 없다(send-to-worker 종료 코드 3)` }
  if (sent.code === 0) return { value: dispatch, why: "" }
  const lost = lostReason(sent)
  if (lost) return { value: dispatch, why: `합치기가 갔는지 모른다(${lost})`, lost, run: owner.found?.run ?? null }
  return { error: `#${pr.number} 를 ${dispatch} 에 보내지 못했다(send-to-worker 종료 코드 ${sent.code})`, value: "", why: "" }
}

// 알리지 못한 「갔는지 모름」 의 value. 차례로 dispatch, 알릴 Run, 까닭이다
const UNSURE = /^(\S+) unsure (\S+) (.+)$/

// 기록 파일에, 파일에 적지 못한 항목(told)을 덮어 읽는다. 파일에 더 새 항목이 있으면 told 의 것은 버린다
function loadRecords(ctx: Context, told: RefreshRecords): RefreshRecords {
  const records = readRefresh(refreshFile(ctx.repo))
  for (const [n, record] of Object.entries(told)) {
    if (records[n] && records[n].at > record.at) delete told[n]
    else records[n] = { ...record }
  }
  return records
}

// loadRecords 로 읽은 기록을 쓴다. 쓰지 못하면 던지고 told 를 그대로 둔다
function saveRecords(ctx: Context, records: RefreshRecords, told: RefreshRecords): void {
  writeRefresh(refreshFile(ctx.repo), ctx.repo, records)
  for (const n of Object.keys(told)) delete told[n]
}

// 갔는지 모르는 합치기 하나를 코디네이터에게 알리고 value 에 dispatch 만 남긴다. 알릴 것이 없거나 보내지 못했으면 그대로 둔다.
// 알린 항목을 told 에도 두어, 기록을 쓰지 못해 파일에 표시가 남아도 두 번 알리지 않는다
function noticeUnsure(n: string, record: RefreshRecord, lookup: Lookup, told: RefreshRecords): void {
  const [, dispatch, run, why] = UNSURE.exec(record.value) ?? []
  if (!dispatch) return
  const text = `#${n} 의 합치기가 ${dispatch} 에 갔는지 모른다(${why}). 다시 보내지 않는다. worker 화면을 확인한 뒤 필요할 때만 전한다`
  log(`CONFLICT-STALLED ${text}`)
  try {
    sendNotice("CONFLICT-STALLED", Number(n), text, lookup.runs.some((entry) => entry.run === run) ? run : primaryRun(lookup))
  } catch (e) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    return
  }
  record.value = dispatch
  told[n] = { ...record }
}

// 기록에 남은 갔는지 모르는 합치기를 모두 알린다(머리 주석의 5). 보내지 못한 것은 기록에 남아 다음 틱이 다시 부른다
function tellUnsure(ctx: Context, lookup: Lookup, told: RefreshRecords): void {
  const records = loadRecords(ctx, told)
  for (const [n, record] of Object.entries(records)) noticeUnsure(n, record, lookup, told)
  if (Object.keys(told).length > 0) saveRecords(ctx, records, told)
}

// 알림이나 기록 쓰기가 던져도 이 틱의 결과를 잃지 않게 한다. 열린 PR 을 읽지 못한 틱에도 앞 틱에 보내지 못한 알림은 보낸다
export async function refreshPrs(ctx: StepContext, state: StepState): Promise<StepResult> {
  const told = parseRefresh(readTold(ctx.previous, "refresh"))
  const tell = () => {
    try {
      tellUnsure(ctx, ctx.lookup, told)
    } catch (e) {
      log(`orch-loop: 갔는지 모르는 합치기 알림을 정리하지 못했다: ${oneLine(e)}`)
    }
  }
  // base 가 움직이면 새로 거는 최신화가 앞 기록을 덮으므로, 앞 틱에 보내지 못한 알림을 먼저 보낸다
  tell()
  const result = await refreshOpen(ctx, state, told)
  tell()
  return { ...result, errors: { ...result.errors, ...toldErrors(ctx.previous, "refresh", told) } }
}

async function refreshOpen(ctx: StepContext, state: StepState, told: RefreshRecords): Promise<StepResult> {
  const { lookup } = ctx
  const { prs, ci, conflictBase, found } = state
  if (!prs.ok) return {}
  const { report, errors } = reporter(ctx)
  // 9-1. 최신화. 충돌 찾기가 받은 base 와 PR HEAD 를 쓴다. 충돌 찾기가 실패한 틱은 건너뛰고 errors.refresh 를 그대로 둔다
  if (ctx.refresh.slots > 0 && (found || prs.mine.length === 0)) {
    try {
      report("refresh", found ? await refreshBehind(ctx, prs.mine, ci ?? {}, conflictBase, found, lookup, told) : null)
    } catch (e) {
      report("refresh", oneLine(e))
    }
  }
  return { errors }
}
