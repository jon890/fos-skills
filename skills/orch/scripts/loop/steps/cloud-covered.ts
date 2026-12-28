// 담당 저장소의 클라우드 작업 추적: 메인이 함께 맡은 저장소(설정 pipeline.main_repos)에서 시작한 세션의 PR 찾기, 보드 연결, 시작 확인과 다시 보내기, 첫 CI 결과와 기한 알림,
//     끝난 기록 닫기를 저장소마다 돈다. 판단은 cloud-prs.ts 의 linkCloudPrs 와 cloud-notices.ts 의 sendCloudNotices 가 하고, 여기서는 그 저장소의 PR 목록과 CI 판정을 준다.
//     시작과 중단 복구는 대기열 단계(launch-queue.ts)가 한다. 설계: docs/features/orch/cloud-session-launch/design.md 의 「담당 저장소」.
//     맡는 쪽       맡은 쪽이 이 루프일 때만 돈다(launch-queue.ts 의 coveredBy). 앞서 맡던 메인의 루프가 죽으면 살아 있는 다음 메인의 루프가 이어받는다. 저장소의 cloud.enabled 를 꺼도 이미 시작한 작업은 끝까지 본다.
//     부르는 양     볼 작업이 없으면 기록만 읽고 끝낸다. Orca, GitHub, git 을 부르지 않는다. 열린 PR 은 세션이 돌거나 PR 이 열린 작업이 있을 때와 아래의 끝난 기록 때문에만 읽는다.
//     끝난 기록     브랜치 이름만으로 찾은 PR 이 닫혀 끝난 기록은 자기 PR 이 늦게 열릴 수 있어, 끝난 뒤 LATE_MS 까지만 OPEN_CHECK_MS 간격으로 열린 PR 을 읽는다.
//                   읽은 시각은 openCheckedAt 에 적는다. 읽지 못했으면 적지 않아 다음 틱에 다시 읽는다. 다시 추적하는 판단은 cloud-prs.ts 의 settleBodies 가 한다.
//                   그 판단은 보드 항목을 본다. 보드를 읽지 못하면 번호를 바꾸지 못하므로 그 기록 때문에는 PR 을 읽지 않고 시각도 적지 않는다.
//                   그래서 보드가 깨져 있는 동안 조회가 늘지 않고, 보드가 돌아온 틱에 바로 다시 본다.
//     PR 번호       PR 목록, CI 판정, 필수 체크 이름은 저장소마다 새로 만들어 메인 저장소의 틱 상태에 합치지 않는다. 번호가 같아도 섞이지 않는다.
//                   알림의 payload 는 PR 번호를 메인 저장소의 것으로 읽으므로 비우고, 번호와 주소는 본문에만 적는다.
//     CI 판정       클라우드 작업이 연 PR 만 CI 감시(ci.ts)와 같은 함수로 판정한다. 첫 결과는 알리고, 실패는 그 PR 을 연 세션에 보낸다. 다른 PR 의 CI 감시는 이 루프의 일이 아니다.
//     충돌과 리뷰   같은 PR 의 충돌과 미해결 리뷰 스레드도 세션에 보낸다. 다른 단계가 읽어 둔 값이 없어 작업마다 OPEN_CHECK_MS 간격으로만 본다. 충돌은 git 으로만 보고, 리뷰 스레드만 GitHub 에서 읽는다.
//     오류          저장소마다 다른 출처(cloud:<이름>)로 적는다. 한 저장소의 실패가 다른 저장소를 막지 않는다. 조회 한도는 따로 나눈다(errors.ts 머리 주석의 「조회 한도」).
//     연결 실패     그 호스트에만 표시한다(launch-queue.ts 의 withRepoGithub). 메인 저장소의 남은 단계는 그대로 돌고, 실패는 loop.log 와 NETWORK-DOWN 으로 남는다.
import { currentChecks, hasCancelled, type HeadRun } from "../../core/checks.ts"
import { allowNoChecksOf } from "../../core/queue-settings.ts"
import { autoMergeConfig } from "../../core/auto-merge.ts"
import { boardItemOf } from "../../lib/cloud/board.ts"
import { cloudRecords, editCloudRecords, prGone, updateCloudRecord, type CloudRecord } from "../../lib/cloud/records.ts"
import { loadConfig } from "../../lib/config.ts"
import { coveredRepos } from "../../lib/coordinator/main-coordinator.ts"
import { repoName } from "../../lib/coordinator/requests.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { conflicts } from "../../lib/git.ts"
import { baseHead, fetchPrHead } from "../../lib/pr/conflicts.ts"
import { ciState, readHeadRuns, requiredNames, reservedError, type Names, withGhReserveErrors } from "../../lib/github/gh.ts"
import { shQuote } from "../../lib/py.ts"
import { relayOpenProblems, sendCloudNotices, sentThisTick, type CloudPlace, type CloudPrs, type SendCloud } from "./cloud-notices.ts"
import { linkable, linkCloudPrs, settleBodies } from "./cloud-prs.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { COVERED_CLOUD_SOURCE as SOURCE, limitCause, limitKeyOf, reporter, reportReasons } from "./errors.ts"
import { coveredBy, inCoveredRepo, withRepoGithub, withRepoName } from "./launch-queue.ts"
import { LATE_MS } from "./merged.ts"
import { openPrs } from "./prs.ts"
import { log, oneLine, type OwnPr, type Prs } from "./shared.ts"
import { folderDoubt } from "../../lib/folder-place.ts"

// 열린 PR 목록이 있어야 볼 수 있는 작업
const watching = (row: CloudRecord) => row.state === "running" || row.state === "overdue" || row.state === "pr-open"
const untold = (row: CloudRecord) => row.failure !== null && !row.notified.failed

// 충돌과 리뷰 스레드, 끝난 기록의 자기 PR 을 보는 간격
const OPEN_CHECK_MS = 10 * 60_000
const checkDue = (row: CloudRecord, now: number) => now - (row.openCheckedAt ?? 0) >= OPEN_CHECK_MS

// 옛 PR 이 닫혀 끝났지만 그 PR 이 남의 것일 수 있어 자기 PR 을 더 찾을 기록
const seeking = (row: CloudRecord, now: number) => prGone(row) && row.prBy === "branch" && now - (row.endedAt ?? 0) < LATE_MS

// 자기 PR 을 찾으면 번호를 바꿀 수 있는지. 보드를 읽지 못하면 settleBodies 가 바꾸지 않는다. 항목이 없는 작업은 보드를 보지 않는다
function movable(repo: string, row: CloudRecord): boolean {
  try {
    boardItemOf(repo, row.item)
    return true
  } catch (error) {
    log(`CLOUD-PR-WAIT ${repoName(repo)} ${row.id} 보드를 읽지 못해 자기 PR 을 찾지 않는다: ${oneLine(error)}`)
    return false
  }
}

const seekDue = (repo: string, row: CloudRecord, now: number) => seeking(row, now) && checkDue(row, now) && movable(repo, row)

// 클라우드 작업이 연 PR 만 판정한다
function judge(repo: string, prs: Prs, allowNoChecks: boolean, failures: string[]): CloudPrs {
  const ci: NonNullable<StepState["ci"]> = {}
  const ciNames = new Map<number, string[]>()
  const ciStale = new Set<number>()
  const waiting = new Set(cloudRecords(repo).flatMap((row) => (row.state === "pr-open" && row.pr !== null ? [row.pr] : [])))
  const rules = new Map<string, Names>()
  for (const pr of prs.ok ? prs.mine.filter((one) => waiting.has(one.number)) : []) {
    let names = rules.get(pr.base)
    if (!names) {
      try {
        names = requiredNames(repo, pr.host, pr.slug, pr.base)
      } catch (error) {
        names = { ok: false, error: oneLine(error) }
      }
      rules.set(pr.base, names)
    }
    if (!names.ok) {
      ciStale.add(pr.number)
      failures.push(`${pr.base} 의 필수 체크 규칙을 읽지 못했다: ${oneLine(names.error)}`)
      continue
    }
    let runs: HeadRun[] = []
    try {
      if (hasCancelled(currentChecks(pr.rollup, pr.head))) runs = withGhReserveErrors(() => readHeadRuns(repo, pr.host, pr.slug, pr.head)) ?? []
    } catch (error) {
      // ci.ts 와 같다. 쉰 조회 때문에 취소를 실패로 읽지 않는다
      if (!reservedError(error)) throw error
      ciStale.add(pr.number)
      failures.push(error.message)
      continue
    }
    ci[String(pr.number)] = { head: pr.head, state: ciState(pr.rollup, names.names, pr.head, allowNoChecks, runs).state }
    ciNames.set(pr.number, names.names)
  }
  return { prs, ci, ciNames, ciStale }
}

// 이 저장소의 기준 브랜치마다 한 번 받아 PR 의 충돌을 본다
function conflictsIn(repo: string, unread: (reason: string) => void): (pr: OwnPr) => string[] | null {
  const bases = new Map<string, ReturnType<typeof baseHead>>()
  return (pr) => {
    if (!bases.has(pr.base)) bases.set(pr.base, baseHead(repo, pr.base))
    const base = bases.get(pr.base)!
    const fetched = base.ok ? fetchPrHead(repo, { number: pr.number, headRefName: pr.branch, headRefOid: pr.head, isCrossRepository: false }) : base
    const merged = base.ok && fetched.ok ? conflicts(repo, base.sha, pr.head) : null
    // 폴더를 둘로 나눠 옮긴 충돌은 git 이 파일을 알려 주지 않는다. 빈 목록은 충돌이 없다는 뜻이라 확인하지 못한 것으로 둔다
    const nameless = merged?.ok && merged.conflict && merged.files.length === 0
    if (merged?.ok && !nameless) return merged.files
    const why = nameless ? "충돌하지만 git 이 파일을 알려 주지 않았다" : merged && !merged.ok ? merged.error : !fetched.ok ? fetched.error : ""
    unread(`#${pr.number} 의 충돌을 확인하지 못했다: ${oneLine(why)}`)
    return null
  }
}

function relayOpen(place: CloudPlace, mine: OwnPr[], deliver: SendCloud): string[] {
  const now = Date.now()
  const looked = (row: CloudRecord) => {
    // 이미 다른 세션에 보낸 틱에는 보낼 수 없으므로 간격을 쓰지 않고 다음 틱에 본다
    if (!checkDue(row, now) || sentThisTick(place)) return false
    updateCloudRecord(place.repo, row.id, (entry) => void (entry.openCheckedAt = now))
    return true
  }
  // 읽지 못한 것은 다음에 다시 본다. 알릴 일이 아니라 로그에만 남긴다
  const unread = (reason: string) => log(`CLOUD-OPEN-SKIP ${repoName(place.repo)} ${reason}`)
  return relayOpenProblems(place, mine, { conflict: conflictsIn(place.repo, unread), threads: () => null, unread }, deliver, looked)
}

// 이 루프가 볼 작업이 있는지. 기록만 보고 없으면 Orca 도 부르지 않는다
const due = (ctx: StepContext, repo: string) => {
  const now = Date.now()
  return cloudRecords(repo).some((row) => linkable(row) || untold(row) || seekDue(repo, row, now)) && coveredBy(ctx.repo, repo) === "mine"
}

async function track(ctx: StepContext, repo: string, deliver: SendCloud): Promise<string[]> {
  const rows = cloudRecords(repo)
  const now = Date.now()
  const seek = rows.some((row) => seekDue(repo, row, now))
  const failures: string[] = []
  const config = loadConfig(repo)
  let prs: Prs = { ok: false, error: "열린 PR 을 읽을 작업이 없다" }
  if (seek || rows.some(watching)) {
    prs = openPrs(repo, config)
    if (!prs.ok) failures.push(`열린 PR 을 읽지 못했다: ${oneLine(prs.error)}${limitCause(prs.cause ?? "")}`)
  }
  // 한 목록을 함께 쓰므로 간격이 남은 기록에도 적는다. 기록마다 다른 틱에 읽으면 조회가 늘어난다. 보드를 읽지 못한 기록은 뺀다
  if (prs.ok && seek) editCloudRecords(repo, (all) => all.filter((row) => seeking(row, now) && movable(repo, row)).forEach((row) => void (row.openCheckedAt = now)))
  if (prs.ok) settleBodies(repo, prs.mine)
  // settleBodies 가 다시 추적하게 한 기록도 이번 틱에 보드와 잇는다
  const unlinked = await linkCloudPrs(repo, cloudRecords(repo).filter(linkable), prs.ok ? prs.mine : [])
  if (unlinked) failures.push(unlinked)
  const allowNoChecks = allowNoChecksOf(config)
  // 담당 저장소의 기준 브랜치를 받는 다른 단계가 없어 늘 빠른 틱처럼 이 단계가 받는다
  const place = { repo, runs: ctx.runs, primary: ctx.primary, allowNoChecks, kind: "fast" as const, autoMerge: autoMergeConfig(config), tickKey: ctx }
  failures.push(...((await sendCloudNotices(place, judge(repo, prs, allowNoChecks, failures), deliver)) ?? []))
  if (prs.ok) failures.push(...relayOpen(place, prs.mine, deliver))
  return failures
}

export async function trackCoveredClouds(ctx: StepContext, _state: StepState): Promise<StepResult> {
  if (!ctx.primary) return {}
  const { report, errors } = reporter(ctx)
  const repos = [...new Set(coveredRepos(ctx.repo))].filter((repo) => repo !== ctx.repo)
  const seen = new Set<string>()
  for (const repo of repos) {
    // 폴더 이름이 같은 저장소는 경로로 나눈다. `@` 뒤는 Run 으로 읽히므로 이름에 두지 않는다
    const twin = repos.some((other) => other !== repo && repoName(other) === repoName(repo))
    const source = `${SOURCE}${(twin ? repo : repoName(repo)).replaceAll("@", "_")}`
    const keys = [`${source}@${ctx.primary}`, limitKeyOf(source, ctx.primary)]
    for (const key of keys) seen.add(key)
    const startedAt = Date.now()
    const settle = (failures: string[]) => {
      if (failures.length || keys.some((key) => ctx.previous[key])) reportReasons(report, source, failures, startedAt)
    }
    const failed = (error: unknown) => [oneLine(error)]
    const doubt = folderDoubt(repo)
    if (doubt !== null) {
      settle([doubt])
      continue
    }
    await inCoveredRepo(async (home) => {
      const deliver: SendCloud = (kind, _pr, row, text, run, immediate) => {
        const body = row.codex
          ? `${withRepoName(`${row.id} Codex`, repo)}\n${text}`
          : `${withRepoName(`${row.id} ${row.title}`, repo)}\n${text}\n이 작업의 orch 명령에는 --repo ${shQuote(repo)} 를 붙인다. orch worker send 에는 붙이지 않고 메인 저장소에서 부른다`
        home(() => sendNotice(kind, null, body, run, ctx.repo, immediate))
      }
      if (!due(ctx, repo)) return home(() => settle([]))
      // 기록도 그 호스트의 표시 안에서 한다. 연결 실패는 오류 알림 대신 네트워크 알림 하나로 간다
      await withRepoGithub(repo, async () => {
        const failures = await track(ctx, repo, deliver).catch(failed)
        home(() => settle(failures))
      })
    }).catch((error: unknown) => settle(failed(error)))
  }
  // 담당에서 뺀 저장소의 지난 오류를 지운다. 다시 맡았을 때 같은 오류를 알릴 수 있어야 한다
  for (const [key, reason] of Object.entries(ctx.previous)) {
    if (reason && key.startsWith(SOURCE) && key.endsWith(`@${ctx.primary}`) && !seen.has(key)) report(key.slice(0, key.indexOf("@")), null)
  }
  return { errors }
}
