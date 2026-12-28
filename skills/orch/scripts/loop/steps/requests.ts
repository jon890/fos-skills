// 답 없는 요청 알림(docs/features/orch/orch-main-coordinator/spec.md REQ9): 이 저장소가 받은 요청 가운데 sent 인 채로 pipeline.request_ack_sec(기본 1800초)가 지났고
//     아직 알리지 않은 것(core/main-coordinator.ts 의 ackOverdue)을 찾아, 답 대상(lib/coordinator/requests.ts 의 replyRunOf)에 REQUEST-NO-ACK 를 한 번 보낸다.
//     보낸 세션에 루프가 없어도 받은 저장소의 루프가 재므로 간다. 보내기가 성공한 뒤에만 기록의 ack_notice_at 을 쓴다. 실패하면 다음 틱이 다시 한다.
//     다시 보낼지는 보낸 메인이 정한다(스펙 DECISION10). 저장소 공유 일이라 틱마다 한 번 돈다. 요청 기록이 없으면 Orca 를 부르지 않는다.
// 전송 식별자가 있는 요청은 같은 단계가 현재 메인에게 남은 알림을 보내고 보드를 복구한다.
// delivery_id 가 없는 delivery_state pending 은 요청 보내기의 전달 미확인이다. 같은 재시도가 확인하고, 확인되면 그 칸을 지운다.
// 일반 요청의 board.retry 는 설정이 깨져 보드를 쓰지 못한 쪽이다. 같은 재시도가 알림 없이 보드만 다시 쓴다.
// 설정 pipeline.main_repos 로 맡은 저장소 가운데 자기 메인이 없는 곳의 요청 기록도 같은 단계가 돈다(lib/coordinator/main-coordinator.ts 의 coveredRepos).
// 그 저장소에서는 이 메인이 받은 요청만 돈다. 받은 메인이 끝난 요청은 저장소 자신에서 찾은 첫 메인이 이어 맡는다.
// 자동 완료 다시 보내기: finish-pr 이 보내지 못해 pending_done 을 남긴 요청은 같은 단계가 lib/coordinator/requests.ts 의 answerRequest 로 done 을 다시 보낸다.
// 공개 지식 요청(전송 식별자 knowledge-public-*)은 일반 알림, 보드, 자동 완료로 보내지 않는다. 이 저장소 요청을 다 돈 뒤
// lib/records/knowledge-public-review.ts 의 publicTick 이 수신 검증, 원고와 카드, 게시, 후보별 회신을 맡는다(docs/features/knowledge/knowledge-public-repo/design.md).

import { ackOverdue, isClosed } from "../../core/main-coordinator.ts"
import {
  answerRequest,
  boardLines,
  hasPendingDelivery,
  isPublicRequest,
  listRequests,
  replyRunOf,
  repoName,
  requestName,
  requestNotice,
  markAckNoticed,
  retryDelivery,
  type RequestRecord,
} from "../../lib/coordinator/requests.ts"
import { publicTick } from "../../lib/records/knowledge-public-review.ts"
import { localDate } from "../../lib/records/study.ts"
import { coveredRepos, findMain, findReceivingMain, runAlive } from "../../lib/coordinator/main-coordinator.ts"
import { knowledgeNext } from "../../lib/help/knowledge.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine } from "./shared.ts"
import { folderDoubt } from "../../lib/folder-place.ts"

// 한 저장소의 요청 기록을 돈다. 맡은 저장소(설정 pipeline.main_repos)의 기록도 같은 길로 돈다
// mine 이 있으면 그 판정이 참인 기록만 돈다(맡은 저장소에서 다른 메인에게 간 요청을 건드리지 않는다)
// 기록 하나가 예외로 끝나도 뒤 기록을 이어서 보고, 이유를 모아 끝에 던진다
function sweepRepo(ctx: StepContext, repo: string, now: number, mine?: (toRun: string) => boolean): void {
  const failures: string[] = []
  for (const record of listRequests(repo)) {
    try {
      sweepRequest(ctx, repo, now, record, mine)
    } catch (e) {
      failures.push(`${record.id}: ${oneLine(e)}`)
    }
  }
  if (failures.length) throw new Error(failures.join("; "))
}

function sweepRequest(ctx: StepContext, repo: string, now: number, record: RequestRecord, mine?: (toRun: string) => boolean): void {
  if (record.delivery_id !== undefined && record.repo !== repo) return
  if (mine && !mine(record.to_run)) return
  if (hasPendingDelivery(record)) {
    try {
      const result = retryDelivery(repo, record.number, ctx.primary)
      for (const line of boardLines(result.boards)) log(line)
      if (result.error) log(`NOTICE-FAIL ${record.id} ${oneLine(result.error)}`)
      if (!result.record) return
      record = result.record
    } catch (e) {
      log(`REQUEST-RETRY-FAIL ${record.id} ${oneLine(e)}`)
      return
    }
  }
  // 공개 지식 요청은 원문을 넣은 알림, 보드, 자동 완료 없이 publicTick 이 맡는다
  if (isPublicRequest(record)) return
  if (record.delivery_id === undefined && record.pending_done && !isClosed(record.state)) {
    const done = answerRequest(repo, record.number, "done", record.pending_done.reason, ctx.primary, new Date(now).toISOString(), { knowledge: { mode: "auto" } })
    log(done.ok ? `REQUEST-DONE ${record.id} to=${done.target}` : `REQUEST-DONE-FAIL ${record.id} ${done.line}`)
    return
  }
  if (record.delivery_state === "pending") return
  if (record.delivery_id !== undefined && record.from.run === null) return
  if (!ackOverdue(record.state, record.created_at, record.ack_notice_at, now, ctx.requestAckSec)) return
  const target = replyRunOf(record)
  if (target === null) {
    // 보낸 세션에 Run 이 없으면 알릴 곳이 없다. 다음 틱에 다시 계산하지 않도록 알린 것으로 표시한다
    markAckNoticed(repo, record.number, new Date(now).toISOString())
    log(`REQUEST-NO-ACK ${record.id} to=- 보낸 세션에 Run 이 없어 알리지 않는다`)
    return
  }
  const minutes = Math.floor((now - Date.parse(record.created_at)) / 60_000)
  const text = `${repoName(record.repo)} 에 보낸 ${requestName(record)}이 ${minutes}분째 받음·보류·거절 답이 없다. 받은 당시 메인 Run: ${record.to_run}. 다시 보낼지 정한다`
  const sent = requestNotice(target, "REQUEST-NO-ACK", record, text)
  if (!sent.ok) {
    log(`NOTICE-FAIL REQUEST-NO-ACK ${record.id} ${oneLine(sent.error)}`)
    return
  }
  markAckNoticed(repo, record.number, new Date(now).toISOString())
  log(`REQUEST-NO-ACK ${record.id} to=${target}`)
}

export async function notifyUnacked(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const errors: Record<string, string | null> = {}
  const now = Date.now()
  try {
    sweepRepo(ctx, ctx.repo, now)
    // 앞 틱에 오류를 남겼을 때만 지운다. 오류가 없던 저장소의 결과 줄은 그대로다
    if (typeof ctx.previous?.requests === "string") errors.requests = null
  } catch (e) {
    log(`orch-loop: 요청 기록을 읽지 못했다: ${oneLine(e)}`)
    errors.requests = oneLine(e)
  }
  if (ctx.primary !== null)
    try {
      // 줄을 만들 때마다 로그에 쓴다. 뒤에서 예외가 나도 앞 줄이 남는다
      await publicTick({ repo: ctx.repo, main: ctx.primary, today: localDate(new Date(now)), now: new Date(now).toISOString(), log: (line) => log(knowledgeNext(line)) })
    } catch (e) {
      log(`KNOWLEDGE-PUBLIC-FAIL ${oneLine(e)}`)
    }
  // 이 메인이 맡은 저장소 가운데 자기 메인이 없는 곳의 요청도 다시 보내고 답 없음을 알린다. 자기 메인이 있으면 그 루프가 맡는다
  // 같은 저장소를 여러 메인이 맡으면 요청을 받은 메인(to_run)만 돈다. 받은 메인이 끝났으면 저장소 자신에서 찾은 첫 메인(findReceivingMain)이 이어 맡는다
  for (const repo of coveredRepos(ctx.repo)) {
    try {
      const doubt = folderDoubt(repo)
      if (doubt !== null) throw new Error(doubt)
      if (findMain(repo).kind !== "none") continue
      let heir: boolean | null = null
      const isHeir = () =>
        (heir ??= (() => {
          const chosen = findReceivingMain(repo, repo).main
          return chosen.kind === "main" && chosen.run === ctx.primary
        })())
      sweepRepo(ctx, repo, now, (toRun) => toRun === ctx.primary || (runAlive(toRun) === false && isHeir()))
    } catch (e) {
      log(`orch-loop: 맡은 저장소 ${repoName(repo)} 의 요청 기록을 읽지 못했다: ${oneLine(e)}`)
    }
  }
  return { errors }
}
