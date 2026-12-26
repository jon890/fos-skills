// 충돌 처리: 내 열린 PR 의 base 충돌을 그 PR 을 만든 기존 worker 에게 풀게 한다. notify-conflicts 와 같은 함수, 같은 기록
//     (state/notify-conflicts.json), 같은 send-to-worker 종료 코드 분류(notify-conflicts.ts 머리 주석의 표)를 쓴다(lib/pr/conflicts.ts).
//     그래서 머지 큐 뒤의 notify-conflicts 와 틱이 차례로 실행될 때 같은 (PR, PR HEAD, 충돌 파일) 을 두 번 보내지 않는다. 둘이 겹쳐 돌면
//     둘 다 기록을 읽은 뒤 보내므로 두 번 보낼 수 있다(기록 파일에 잠금이 없다). 새 worker 는 띄우지 않는다.
//     내 열린 PR 이 없으면 git fetch 없이 끝낸다. 열린 PR 을 읽지 못한 틱은 건너뛴다.
//     1. lib/pr/conflicts.ts 의 findConflicts(base 는 origin/HEAD 가 가리키는 브랜치, 없으면 main). 실패하면 `WATCH-ERROR conflicts: …`. 조회 한도는 따로 나눈다(errors.ts 머리 주석의 「조회 한도」)
//     2. 내 PR 만 남긴다. 상대 맥 설정이 있으면 이 맥이 맡은 PR 만 처리한다. 작성자를 정하지 못하면 `WATCH-ERROR conflicts: …` 를 쓴다
//     3. 기록에 있는 (PR, PR HEAD, 충돌 파일) 은 넘어간다. 아니면 브랜치의 워크트리와 worker 행(lib/worker/workers.ts)을 찾아 resolveConflict 와
//        concludeConflict 를 부른다. 워크트리나 dispatch 가 없으면 orphan 이다. worker-list 를 읽지 못하면 그 PR 은 기록하지 않고
//        `WATCH-ERROR conflicts: worker 목록을 읽지 못했다: …` 를 쓴다
//     4. orphan 이면 Run 에 Orca 메시지로 CONFLICT-ORPHAN(pr 은 PR 번호, text 는 이유)을 쓴다
//     5. send-to-worker 가 2(사용법 오류)로 끝나면 그 틱의 충돌 처리를 멈추고 `WATCH-ERROR conflicts: send-to-worker 사용법 오류` 를 쓴다.
//        notify-conflicts 는 2 로 끝나지만 루프는 끝내지 않는다. 끝내면 질문 확인도 멈춘다
//     6. PR 하나의 처리가 예외로 끝나면 `WATCH-ERROR conflicts: #<PR> 의 충돌을 처리하지 못했다: …` 를 쓰고 뒤 PR 을 이어서 본다. 기록하지 않은 PR 은 다음 틱이 다시 본다
//     resolveConflict 의 줄(`<dispatch> 에 알렸다` 따위)은 로그에 쓴다. send-to-worker 를 틱 자식 안에서 기다리는 동안에도
//     부모의 생존 타이머가 alive_at 을 쓴다.
//     클라우드 작업이 연 PR 은 worker 대신 그 PR 을 연 세션에 보낸다(cloud-notices.ts 의 relayOpenProblems). 여기서 읽은 충돌과, 앞 단계가 읽은 미해결 스레드 수를 함께 넘긴다.
//     (PR, PR HEAD, 충돌 파일) 기록과 pr-conflict 이벤트는 다른 PR 처럼 한 번 남긴다. 계약 머리 자동 합치기로 풀 수 있는 충돌은 그것부터 해 보고, 실패하면 다음 틱에 보낸다.
//     보내거나 알린 뒤 기록을 쓰지 못한 결과는 루프가 들고 있다가(lib/worker/told-notices.ts) 다음 틱에 기록만 다시 쓴다. 같은 알림을 틱마다 보내지 않는다.
//     시작 확인 시간 초과는 action stalled 와 CONFLICT-STALLED 로 worker 의 Run 에 Orca 메시지로 쓰고 자동 재전송하지 않는다.

import { concludeConflict, conflictFailure, findConflicts, loadNotified, notifiedFile, notifiedKey, resolveConflict } from "../../lib/pr/conflicts.ts"
import type { ConflictOutcome, Found, OpenPr, WorkerFound } from "../../lib/pr/conflicts.ts"
import { loadConfig } from "../../lib/config.ts"
import { contractSettings, onlyContracts } from "../../lib/pr/contract-merge.ts"
import { cloudOpen } from "./ci.ts"
import { relayOpenProblems, sendToRun } from "./cloud-notices.ts"
import { apiTarget, isOwnPr, readOwnAuthors } from "../../lib/github/gh.ts"
import { defaultBase } from "../../lib/git.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { branchWorktree, worktreePaths } from "../../lib/worker/workers.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { unreadReason } from "../pr-ownership.ts"
import { limitCause, reporter, reportReasons } from "./errors.ts"
import { log, oneLine, ownerOf, primaryRun } from "./shared.ts"
import { isObject } from "../../core/json.ts"
import { readTold, toldErrors } from "../../lib/worker/told-notices.ts"
import type { Lookup, OwnPr } from "./shared.ts"

// untold 는 갔는지 모른다는 알림을 아직 보내지 못한 것이다
type Recorded = Extract<ConflictOutcome, { kind: "record" }> & { untold?: true }
type Told = Record<string, Recorded | undefined>

// 앞 틱이 처리했지만 기록하지 못한 결과. 열쇠는 기록과 같은 notifiedKey 다
function toldConflicts(previous: Record<string, unknown>): Told {
  const rows = Object.entries(readTold(previous, "conflicts"))
  return Object.fromEntries(rows.filter((row): row is [string, Recorded] => isObject(row[1]) && row[1].kind === "record" && typeof row[1].value === "string"))
}

// 충돌 처리(머리 주석의 「충돌 처리」). 결과는 errors.conflicts 에 둘 이유들이다
async function handleConflicts(ctx: StepContext, lookup: Lookup, base: string, found: Found, told: Told): Promise<string[]> {
  const { baseSha } = found
  const authors = new Map<string, string[]>()
  const mine: { pr: OpenPr; files: string[] }[] = []
  for (const item of found.found) {
    const host = apiTarget(item.pr.url)?.host
    if (!host) return [`#${item.pr.number} 의 PR URL 을 읽지 못했다: ${JSON.stringify(item.pr.url ?? null)}`]
    if (!authors.has(host)) {
      const own = readOwnAuthors(ctx.repo, host)
      if (!own.authors) return [`내 PR 의 작성자를 정하지 못했다(${host} 의 gh api user 실패). config.json 의 pipeline.authors 로 준다${limitCause(own.why)}`]
      authors.set(host, own.authors)
    }
    if (isOwnPr({ author: { login: item.pr.author?.login ?? "" } }, authors.get(host) ?? [])) mine.push(item)
  }
  const notified = notifiedFile(ctx.repo)
  const state = loadNotified(notified)
  const primary = primaryRun(lookup)
  const errors = new Set<string>()
  const clouds = cloudOpen(ctx.repo)
  const keys = new Set(mine.map(({ pr, files }) => notifiedKey(pr.number, pr.headRefOid, files)))
  for (const key of Object.keys(told)) if (!keys.has(key) || Object.hasOwn(state, key)) delete told[key]
  for (const { pr, files } of mine) {
    try {
      if (ctx.skipPeerPr(pr.number, pr.headRefName)) continue
    } catch (e) {
      // 담당 범위를 읽지 못한 PR 만 다음 틱으로 미루고 뒤 PR 은 이어서 본다
      errors.add(unreadReason(pr.number, e))
      continue
    }
    const key = notifiedKey(pr.number, pr.headRefOid, files)
    if (Object.hasOwn(state, key)) continue
    log(`#${pr.number} CONFLICTING ${pr.headRefName}: ${files.join(" ")}`)
    try {
      lookup.paths ??= worktreePaths(ctx.repo)
      let path = lookup.paths.get(pr.headRefName)
      if (!path && clouds.has(pr.number)) {
        const tree = branchWorktree(ctx.repo, pr.headRefName)
        // 맥이 이어받았는지 몰라 기록하지 않고 다음 틱에 다시 본다. 이유는 뒤이은 relayOpenProblems 가 낸다
        if (!tree.ok) continue
        path = tree.found?.path
      }
      let target: WorkerFound
      // 그 worker 를 띄운 Run. 모르면 주 Run 이다(Run 규칙은 docs/features/orch/orch-main-coordinator/design.md)
      let run = primary
      if (!path) {
        if (clouds.has(pr.number)) {
          if (!contractsFirst(ctx.repo, pr, files)) {
            await concludeConflict(notified, { repo: ctx.repo, base, run }, pr, files, baseSha, { kind: "record", value: "cloud", action: "notified", worker: null, reason: null })
            continue
          }
          target = { orphan: "계약 파일을 자동으로 합치지 못했다. 다음 틱에 이 PR 을 연 클라우드 세션에 보낸다" }
        } else target = { orphan: "워크트리 없음. 새 worker 는 띄우지 않는다" }
      } else {
        const owner = ownerOf(path, lookup)
        if (!owner.ok) {
          // 알리지도 기록하지도 않는다. 다음 틱이 다시 본다
          errors.add(`worker 목록을 읽지 못했다: ${oneLine(owner.error)}`)
          continue
        }
        if (owner.found) run = owner.found.run ?? primary
        target = owner.found ? { path, row: owner.found.row } : { orphan: "그 워크트리의 dispatch 없음. 새 worker 는 띄우지 않는다" }
      }
      const fireCtx = { repo: ctx.repo, base, run }
      const before = told[key]
      const outcome: ConflictOutcome = before ?? (await resolveConflict({ repo: ctx.repo, base, baseSha, pr, files, found: target, run, dryRun: false, out: log }))
      if (outcome.kind === "usage") {
        errors.add("send-to-worker 사용법 오류")
        break
      }
      if (outcome.kind !== "record") continue
      if ((!before || before.untold) && (outcome.action === "orphan" || outcome.action === "stalled")) {
        try {
          if (outcome.action === "stalled") sendNotice("CONFLICT-STALLED", pr.number, outcome.reason ?? "", run)
          else sendNotice("CONFLICT-ORPHAN", pr.number, outcome.reason ?? "", run)
        } catch (e) {
          log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
          // 갔을 수 있는 결과는 unsure 표시까지 쓰지 못했어도 다음 틱이 worker 에게 다시 보내지 않고 알림만 다시 보낸다
          if (outcome.action === "stalled") told[key] = { ...outcome, untold: true }
          continue
        }
      }
      // 기록을 쓰지 못하면 여기서 던진다. 다음 틱은 worker 와 코디네이터에게 다시 보내지 않고 기록만 다시 쓴다
      told[key] = { ...outcome, untold: undefined }
      await concludeConflict(notified, fireCtx, pr, files, baseSha, outcome)
      delete told[key]
    } catch (e) {
      // 기록하지 않은 PR 은 다음 틱에 다시 본다. 이 PR 때문에 뒤 PR 의 worker 가 알림을 받지 못하게 하지 않는다
      errors.add(`#${pr.number} 의 충돌을 처리하지 못했다: ${conflictFailure(e)}`)
    }
  }
  return [...errors]
}

// 계약 머리 자동 합치기를 먼저 해 볼 충돌인지
function contractsFirst(repo: string, pr: OpenPr, files: string[]): boolean {
  const contracts = pr.isCrossRepository ? null : contractSettings(loadConfig(repo))
  return contracts !== null && onlyContracts(files, contracts)
}

// 이번 틱에 찾은 이 PR 의 충돌 파일. 모르거나 자동 합치기를 아직 해 보지 않았으면 null 이다. unread 는 확인하지 못한 이유를 받는다
function conflictFiles(repo: string, found: Found | null, pr: OwnPr, unread: (reason: string) => void): string[] | null {
  const same = (one: OpenPr) => one.number === pr.number && one.headRefOid === pr.head
  if (!found) return null
  if (found.clean.some(same)) return []
  const hit = found.found.find((one) => same(one.pr))
  if (!hit) return null
  // 폴더를 둘로 나눠 옮긴 충돌은 git 이 파일을 알려 주지 않는다. 빈 목록은 충돌이 없다는 뜻이라 확인하지 못한 것으로 둔다
  if (hit.files.length === 0) {
    unread(`#${pr.number} 의 충돌을 확인하지 못했다: 충돌하지만 git 이 파일을 알려 주지 않았다`)
    return null
  }
  const tried = Object.hasOwn(loadNotified(notifiedFile(repo)), notifiedKey(pr.number, pr.head, hit.files))
  return tried || !contractsFirst(repo, hit.pr, hit.files) ? hit.files : null
}

export async function settleConflicts(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { lookup } = ctx
  const { prs } = state
  if (!prs.ok) return {}
  const { report, errors } = reporter(ctx)
  // 9. 충돌 처리. 내 열린 PR 이 없으면 git fetch 없이 끝낸다. 열린 PR 을 읽지 못한 틱은 건너뛰고 errors.conflicts 를 그대로 둔다
  const conflictBase = defaultBase(ctx.repo) ?? "main"
  let found: Found | null = null
  const startedAt = Date.now()
  const failed: string[] = []
  const told = toldConflicts(ctx.previous)
  try {
    if (prs.mine.length > 0) {
      const got = findConflicts(ctx.repo, conflictBase)
      if (got.ok) found = got
      failed.push(...(got.ok ? await handleConflicts(ctx, lookup, conflictBase, got, told) : [oneLine(got.error)]))
    }
  } catch (e) {
    failed.push(oneLine(e))
  }
  if (cloudOpen(ctx.repo).size > 0) {
    try {
      const unread = (reason: string) => void failed.push(reason)
      const facts = { conflict: (pr: OwnPr) => conflictFiles(ctx.repo, found, pr, unread), threads: (pr: OwnPr) => state.threads.get(pr.number) ?? null, unread }
      failed.push(...relayOpenProblems(ctx, prs.mine, facts, sendToRun(ctx.repo)))
    } catch (e) {
      failed.push(oneLine(e))
    }
  }
  reportReasons(report, "conflicts", failed, startedAt)
  return { errors: { ...errors, ...toldErrors(ctx.previous, "conflicts", told) }, conflictBase, found }
}
