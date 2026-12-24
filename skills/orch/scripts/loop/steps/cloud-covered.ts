// 담당 저장소의 클라우드 작업 추적: 메인이 함께 맡은 저장소(설정 pipeline.main_repos)에서 시작한 세션의 PR 찾기, 보드 연결, 시작 확인과 다시 보내기, 첫 CI 결과와 기한 알림,
//     끝난 기록 닫기를 저장소마다 돈다. 판단은 cloud-prs.ts 의 linkCloudPrs 와 cloud-notices.ts 의 sendCloudNotices 가 하고, 여기서는 그 저장소의 PR 목록과 CI 판정을 준다.
//     시작과 중단 복구는 대기열 단계(launch-queue.ts)가 한다. 설계: docs/features/orch/cloud-session-launch/design.md 의 「담당 저장소」.
//     맡는 쪽       맡은 쪽이 이 루프일 때만 돈다(launch-queue.ts 의 coveredBy). 앞서 맡던 메인의 루프가 죽으면 살아 있는 다음 메인의 루프가 이어받는다. 저장소의 cloud.enabled 를 꺼도 이미 시작한 작업은 끝까지 본다.
//     부르는 양     볼 작업이 없으면 기록만 읽고 끝낸다. Orca, GitHub, git 을 부르지 않는다. 열린 PR 은 세션이 돌거나 PR 이 열린 작업이 있을 때만 읽는다.
//     PR 번호       PR 목록, CI 판정, 필수 체크 이름은 저장소마다 새로 만들어 메인 저장소의 틱 상태에 합치지 않는다. 번호가 같아도 섞이지 않는다.
//                   알림의 payload 는 PR 번호를 메인 저장소의 것으로 읽으므로 비우고, 번호와 주소는 본문에만 적는다.
//     CI 판정       첫 결과를 아직 알리지 않은 PR 만 CI 감시(ci.ts)와 같은 함수로 판정한다. 그 뒤의 실패는 알리지 않는다. 담당 저장소의 CI 감시는 이 루프의 일이 아니다.
//     오류          저장소마다 다른 출처(cloud:<이름>)로 적는다. 한 저장소의 실패가 다른 저장소를 막지 않는다.
//     연결 실패     그 호스트에만 표시한다(launch-queue.ts 의 withRepoGithub). 메인 저장소의 남은 단계는 그대로 돌고, 실패는 loop.log 와 NETWORK-DOWN 으로 남는다.
import { currentChecks, hasCancelled } from "../../core/checks.ts"
import { allowNoChecksOf } from "../../core/queue-settings.ts"
import { cloudRecords, type CloudRecord } from "../../lib/cloud/records.ts"
import { loadConfig } from "../../lib/config.ts"
import { coveredRepos } from "../../lib/coordinator/main-coordinator.ts"
import { repoName } from "../../lib/coordinator/requests.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { ciState, readHeadRuns, requiredNames, type Names } from "../../lib/github/gh.ts"
import { shQuote } from "../../lib/py.ts"
import { sendCloudNotices, type CloudPrs, type SendCloud } from "./cloud-notices.ts"
import { linkable, linkCloudPrs } from "./cloud-prs.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { COVERED_CLOUD_SOURCE as SOURCE, reporter } from "./errors.ts"
import { coveredBy, inCoveredRepo, withRepoGithub, withRepoName } from "./launch-queue.ts"
import { openPrs } from "./prs.ts"
import { oneLine, type Prs } from "./shared.ts"

// 열린 PR 목록이 있어야 볼 수 있는 작업
const watching = (row: CloudRecord) => row.state === "running" || row.state === "overdue" || row.state === "pr-open"
const untold = (row: CloudRecord) => row.failure !== null && !row.notified.failed

// 첫 CI 결과를 기다리는 PR 만 판정한다
function judge(repo: string, prs: Prs, allowNoChecks: boolean, failures: string[]): CloudPrs {
  const ci: NonNullable<StepState["ci"]> = {}
  const ciNames = new Map<number, string[]>()
  const ciStale = new Set<number>()
  const waiting = new Set(cloudRecords(repo).flatMap((row) => (row.state === "pr-open" && row.pr !== null && !row.notified.ci ? [row.pr] : [])))
  for (const pr of prs.ok ? prs.mine.filter((one) => waiting.has(one.number)) : []) {
    let names: Names
    try {
      names = requiredNames(repo, pr.host, pr.slug, pr.base)
    } catch (error) {
      names = { ok: false, error: oneLine(error) }
    }
    if (!names.ok) {
      ciStale.add(pr.number)
      failures.push(`${pr.base} 의 필수 체크 규칙을 읽지 못했다: ${oneLine(names.error)}`)
      continue
    }
    const runs = hasCancelled(currentChecks(pr.rollup, pr.head)) ? (readHeadRuns(repo, pr.host, pr.slug, pr.head) ?? []) : []
    ci[String(pr.number)] = { head: pr.head, state: ciState(pr.rollup, names.names, pr.head, allowNoChecks, runs).state }
    ciNames.set(pr.number, names.names)
  }
  return { prs, ci, ciNames, ciStale }
}

// 이 루프가 볼 작업이 있는지. 기록만 보고 없으면 Orca 도 부르지 않는다
const due = (ctx: StepContext, repo: string) => cloudRecords(repo).some((row) => linkable(row) || untold(row)) && coveredBy(ctx.repo, repo) === "mine"

async function track(ctx: StepContext, repo: string, deliver: SendCloud): Promise<string[]> {
  const rows = cloudRecords(repo)
  const failures: string[] = []
  const config = loadConfig(repo)
  let prs: Prs = { ok: false, error: "열린 PR 을 읽을 작업이 없다" }
  if (rows.some(watching)) {
    prs = openPrs(repo, config)
    if (!prs.ok) failures.push(`열린 PR 을 읽지 못했다: ${oneLine(prs.error)}`)
  }
  const unlinked = await linkCloudPrs(repo, rows.filter(linkable), prs.ok ? prs.mine : [])
  if (unlinked) failures.push(unlinked)
  const allowNoChecks = allowNoChecksOf(config)
  // 담당 저장소의 기준 브랜치를 받는 다른 단계가 없어 늘 빠른 틱처럼 이 단계가 받는다
  const place = { repo, runs: ctx.runs, primary: ctx.primary, allowNoChecks, kind: "fast" as const }
  failures.push(...((await sendCloudNotices(place, judge(repo, prs, allowNoChecks, failures), deliver)) ?? []))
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
    seen.add(`${source}@${ctx.primary}`)
    const settle = (failures: string[]) => {
      if (failures.length || ctx.previous[`${source}@${ctx.primary}`]) report(source, failures.length ? failures.join("; ") : null)
    }
    const failed = (error: unknown) => [oneLine(error)]
    await inCoveredRepo(async (home) => {
      const deliver: SendCloud = (kind, _pr, row, text, run) => {
        const body = `${withRepoName(`${row.id} ${row.title}`, repo)}\n${text}\n이 작업의 orch 명령에는 --repo ${shQuote(repo)} 를 붙인다`
        home(() => sendNotice(kind, null, body, run, ctx.repo))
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
