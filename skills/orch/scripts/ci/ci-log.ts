// 실패한 CI job 의 로그를 실행이 끝나기 전에도 받아 실패 줄만 보이고, --rerun 이면 실패 job 을 다시 돌린다.
// 계약은 docs/features/merge/orch-ci-log/spec.md, 동작과 출력 줄은 design.md 의 「인터페이스와 데이터」 와 「실패와 일관성」 이다.
// 순수 함수(인자 풀기, 로그 정리, 줄 고르기, 롤업 나누기)는 core/ci-log.ts 에 있다.
//
// 사용법:
//     ci-log.ts [<PR 번호> | <job 주소>] [--job <job 번호 | job 주소>] [--rerun [--max-wait <초>]]
//
//     인자가 없으면 작업 폴더의 지금 브랜치 PR 이다. PR 이면 지금 HEAD 실행의 실패 job 을 모두, job 이면 그 job 하나를 본다.
//     job 번호는 PR 번호와 나눌 수 없어 --job 으로만 받는다.
//     --rerun     실패 job 이 든 실행이 끝나기를 기다렸다가 다시 돌린다. PR 이면 그 실행의 실패 job 전부, job 이면 그 job 하나다.
//                 주 checkout 에서 쓴다. 워크트리(worker)에서는 지시서 permissions 에 ci-rerun 이 있을 때 자기 작업의 PR 만 되고,
//                 허락이나 작업 대상을 확인하지 못하면 거절한다(스펙 REQ8, DECISION6).
//                 실패 job 의 회차가 실행의 회차보다 작으면 이미 다시 돌린 것이라 건너뛴다.
//     --max-wait  --rerun 이 기다리는 전체 한도(초). 기본 540. 넘으면 남은 실행을 WAITING 으로 알리고 3 으로 끝난다.
//
//     저장소 문맥과 --repo 는 받지 않는다. 명령 표의 저장소 문맥은 워크트리에서도 주 checkout 을 채워
//     지금 브랜치의 PR, worker 판별, 로그 자리가 모두 틀어진다(설계 DECISION3). 모두 작업 폴더의 최상위 폴더로 정한다.
//     gh 응답은 캐시하지 않는다. 대기 중 조회가 옛 상태를 읽고 큰 로그가 캐시에 쌓이기 때문이다.
//
// 출력(stdout):
//     JOB <job 이름> <결론> <job 주소> [(필수 아님)]   실패 job 마다 머리 줄. 아래에 두 칸 들여 쓴 고른 줄이 온다
//       (고를 줄이 없어 끝 <n>줄)                       고른 줄이 없을 때 끝 줄 앞에 한 줄
//     LOG <파일>                 제어 문자를 지운 전체 로그. <최상위>/.orch/scratch/ci-log/<job>.log, Git 이 무시하지 않으면 시스템 임시 폴더
//     EXTERNAL <이름> <주소>      Actions job 이 아닌 실패. GitHub 체크에 요약이나 본문이 있으면 아래에 짧게 보인다
//     PENDING <이름>             아직 끝나지 않은 체크나 job
//     NO-FAILED <대상> 진행 중 <n>  실패한 job 도 외부 실패도 없다
//     RERUN <실행 주소> <job 이름, 쉼표로>   다시 돌리기를 요청했다
//     ALREADY <실행 주소>         이미 다시 돌린 실행이라 건너뛰었다
//     WAITING <실행 주소>         한도 안에 끝나지 않아 다시 돌리지 않았다
//     NEXT <명령>                 이어서 기다리려면 다시 부를 명령
//     REFUSED <이유>              워크트리에서 재실행 허락이나 작업 대상을 확인하지 못했다
//     ERROR <무엇을 하다가> <원인>  (stderr) 조회, 로그 받기, 다시 돌리기 실패
//
// 종료 코드(겹치면 1 > 3 > 0):
//     0  실패 로그나 외부 실패를 보였다. --rerun 이면 모든 대상을 다시 돌렸거나 이미 다시 돌린 것뿐이다
//     1  조회, 로그 받기, 다시 돌리기 가운데 하나라도 실패했다. 워크트리에서 부른 --rerun 의 허락을 확인하지 못해 거절했다
//     2  사용법 오류. git 저장소 밖에서 불렀다
//     3  아직이다. 실패가 없다(NO-FAILED), 가리킨 job 이 진행 중이다, --rerun 의 대기 한도를 넘겼다
//
// 환경 변수: GH(gh 실행 파일), ORCH_CI_LOG_POLL_MS(--rerun 의 조회 간격, 기본 15000. 테스트가 줄인다)

import { WriteHeld } from "../lib/queue/protection.ts"
import { guarded } from "../lib/pr/guarded-write.ts"
import { existsSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { readJobLog } from "../lib/github/action-job-log.ts"
import { expandArgs } from "../lib/args.ts"
import { apiTarget, gh, ghJson, readHeadRuns, requiredNames } from "../lib/github/gh.ts"
import { git, mainCheckout } from "../lib/git.ts"
import { makeFolder, isWorktree, workFolder, worktreeFolder } from "../lib/folder-place.ts"
import { NO_LIMIT_MS } from "../lib/proc.ts"
import { shQuote } from "../lib/py.ts"
import { readLaunch } from "../lib/launch/launched.ts"
import { orcaJson } from "../lib/orca.ts"
import { allows, readSpecFrontmatter, specDiagnostics } from "../lib/spec/spec-frontmatter.ts"
import { cleanLog, parseTarget, pickLines, splitChecks } from "../core/ci-log.ts"
import type { FailedJob, Split } from "../core/ci-log.ts"
import { currentChecks, FAILED_CONCLUSIONS, hasCancelled } from "../core/checks.ts"
import { findSecret } from "../core/knowledge-secrets.ts"
import { renderHelp } from "../lib/help/format.ts"
import { CI_LOG, CI_NEXT, next } from "../lib/help/tools.ts"
import { readLive } from "../lib/folder-paths.ts"

const OPTIONS = {
  job: { type: "string" },
  rerun: { type: "boolean" },
  "max-wait": { type: "string" },
  help: { type: "boolean" },
} as const

const USAGE = "orch ci log [<PR> | <job 주소>] [--job <job 번호>] [--rerun [--max-wait <초>]]"
const REFUSED = "지시서에서 ci-rerun 허락을 확인하지 못했다. orch worker ask 로 코디네이터에게 요청한다"
const DEFAULT_MAX_WAIT_SEC = 540
const DEFAULT_POLL_MS = 15_000

type Job = { id: number; name: string; status: string; conclusion: string | null; run_id: number; run_attempt?: number; html_url: string }
type Run = { status: string; run_attempt?: number; html_url: string }
type Pr = { number: number; url: string; headRefOid: string; baseRefName: string; headRefName?: string; isCrossRepository?: boolean; statusCheckRollup: unknown }
type Where = { host: string; slug: string }
type RerunScope = { dispatch: string; branch?: string; pr?: number }
type External = Split["external"][number]
type CheckRunOutput = { name: string; details_url: string | null; conclusion: string | null; output?: { summary?: string; text?: string } | null }

const out = (line: string) => process.stdout.write(next(line, CI_NEXT) + "\n")
const err = (line: string) => process.stderr.write(next(line, CI_NEXT) + "\n")
// 오류 글의 마지막 비지 않은 줄. gh 는 원인(HTTP 상태, GraphQL 오류)을 끝 줄에 낸다
const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim() || "원인 없음"

function usage(reason: string): number {
  err(`ci-log: ${reason}`)
  err(`사용법: ${USAGE}`)
  err("다음: orch ci log --help 로 옵션을 확인한다")
  return 2
}

function api<T>(where: Where, path: string, cwd: string) {
  return ghJson<T>(["api", "--hostname", where.host, `repos/${where.slug}/${path}`], { cwd, cache: false })
}

function externalOutputLines(value: unknown): string[] {
  if (typeof value !== "string") return []
  const clean = cleanLog(value).trim()
  // 비밀값 탐지는 값을 어디까지 가려야 하는지 알려 주지 않는다. 따옴표나 줄바꿈 뒤의 값도 새지 않게 필드 전체를 가린다.
  if (findSecret(clean)) return ["(비밀값이 감지되어 출력을 가렸다)"]
  const lines = clean
    .slice(0, 1200)
    .split("\n")
    .filter((line) => line.trim())
  return clean.length > 1200 || lines.length > 12 ? [...lines.slice(0, 12), "…"] : lines
}

function externalOutputs(pr: Pr, external: External[], where: Where, cwd: string): Map<External, string[]> {
  const outputs = new Map<External, string[]>()
  if (external.length === 0 || !pr.headRefOid) return outputs
  const rows = currentChecks(pr.statusCheckRollup, pr.headRefOid)
  const checkRows = external.flatMap((row) => {
    const matches = rows.filter((raw) => (raw.name ?? raw.context) === row.name && (raw.detailsUrl ?? raw.targetUrl ?? "") === row.url)
    const [check] = matches
    return matches.length === 1 && check.__typename === "CheckRun" && typeof check.conclusion === "string" && FAILED_CONCLUSIONS.includes(check.conclusion)
      ? [{ row, conclusion: check.conclusion.toLowerCase() }]
      : []
  })
  if (checkRows.length === 0) return outputs
  const path = `repos/${where.slug}/commits/${encodeURIComponent(pr.headRefOid)}/check-runs?per_page=100`
  const got = ghJson<Array<{ check_runs: CheckRunOutput[] }>>(["api", "--hostname", where.host, "--paginate", "--slurp", path], { cwd, cache: false })
  if (!got.ok || !Array.isArray(got.data)) return outputs
  const runs = got.data.flatMap((page) => (Array.isArray(page?.check_runs) ? page.check_runs : []))
  for (const { row, conclusion } of checkRows) {
    const matches = runs.filter((run) => run?.name === row.name && (run.details_url ?? "") === row.url && run.conclusion === conclusion)
    if (matches.length !== 1) continue
    const output = matches[0].output
    outputs.set(row, [...externalOutputLines(output?.summary), ...externalOutputLines(output?.text)])
  }
  return outputs
}

// 같은 HEAD 의 새 실행에 밀려 취소된 실행의 체크를 머지 전 검사와 같은 기준(core/checks.ts 의 supersedeCancelled)으로 뺀 롤업.
// 실행 목록을 읽지 못하면 롤업을 그대로 둔다. 남은 행은 이미 이름마다 골랐으므로, 뒤에서 시작 시각으로 다시 고르지 않게 시각을 지운다
function withoutSuperseded(pr: Pr, where: Where, cwd: string): unknown {
  if (!pr.headRefOid || !hasCancelled(pr.statusCheckRollup)) return pr.statusCheckRollup
  const runs = readHeadRuns(cwd, where.host, where.slug, pr.headRefOid, true)
  return runs?.length ? currentChecks(pr.statusCheckRollup, pr.headRefOid, runs).map((row) => ({ ...row, startedAt: null })) : pr.statusCheckRollup
}

function sleep(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// 터미널의 현재 dispatch 와 시작 기록을 맞춘다. 대체된 실행의 허락은 쓰지 않는다.
function workerRerunScope(repo: string, worktree: string): RerunScope | null {
  const terminal = process.env.ORCA_TERMINAL_HANDLE?.trim()
  if (!terminal) return null
  try {
    const active = orcaJson<{ dispatchId?: string }>(["orchestration", "check", "--terminal", terminal, "--peek"], { timeoutMs: 15_000 })
    if (!active.ok || typeof active.data?.dispatchId !== "string") return null
    const launch = readLaunch(repo, active.data.dispatchId)
    if (!launch?.spec || launch.worktree !== worktree || launch.terminal !== terminal) return null
    const spec = readSpecFrontmatter(readLive(launch.spec))
    if (spec.format === "invalid") {
      for (const diagnostic of specDiagnostics(spec, launch.spec)) err(diagnostic)
      return null
    }
    if (spec.format !== "frontmatter" || !allows(spec.meta, "ci-rerun")) return null
    if (spec.meta.kind === "review" || spec.meta.kind === "verify") {
      return spec.meta.pr === undefined ? null : { dispatch: launch.dispatch, pr: spec.meta.pr }
    }
    const branch = spec.meta.branch
    const current = git(worktree, ["branch", "--show-current"])
    if (!branch || launch.branch !== branch || current.code !== 0 || current.stdout.trim() !== branch) return null
    return { dispatch: launch.dispatch, branch, pr: spec.meta.pr }
  } catch {
    return null
  }
}

// 전체 로그 자리. 작업 트리의 <작업 폴더>/scratch/ci-log 가 Git 이 무시하는 곳이면 거기, 아니면 시스템 임시 폴더다(설계 DECISION4)
function logDir(top: string): string {
  // 워크트리에 옛 이름의 scratch 만 남아 있으면 그쪽에 이어 쓴다
  const local = join(top, isWorktree(top) ? worktreeFolder(top, "scratch") : workFolder(mainCheckout(top)), "scratch", "ci-log")
  return git(top, ["check-ignore", "-q", join(local, "x.log")]).code === 0 ? local : join(tmpdir(), "orch-ci-log")
}

export function main(argv: string[]): number {
  // --rerun 의 대기 한도는 부른 때부터 잰다. 로그를 받는 시간도 한도에 든다(스펙 DECISION8)
  const started = Date.now()
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch (e) {
    return usage((e as Error).message)
  }
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(`${renderHelp(CI_LOG)}\n`)
    return 0
  }
  if (positionals.length > 1) return usage("위치 인자는 하나다")
  // Number("") 는 0 이라 빈 값을 따로 거른다
  const maxWait = values["max-wait"] === undefined ? DEFAULT_MAX_WAIT_SEC : Number(values["max-wait"].trim() || Number.NaN)
  if (!Number.isFinite(maxWait) || maxWait < 0) return usage(`--max-wait 는 0 이상의 초다: ${values["max-wait"]}`)
  if (values["max-wait"] !== undefined && !values.rerun) return usage("--max-wait 는 --rerun 과 함께 쓴다")
  const target = parseTarget(positionals[0], values.job)
  if (typeof target === "string") return usage(target)

  const shown = git(process.cwd(), ["rev-parse", "--show-toplevel"])
  if (shown.code !== 0 || !shown.stdout.trim()) return usage("git 저장소 안에서 부른다")
  const top = realpathSync(shown.stdout.trim())
  const main = mainCheckout(top)
  const workerWrite = values.rerun && top !== main
  const scope = workerWrite ? workerRerunScope(main, top) : null
  if (workerWrite && !scope) {
    out(`REFUSED ${REFUSED}`)
    return 1
  }

  let failed = false
  let waiting = false
  const fail = (what: string, reason: string) => {
    failed = true
    err(`ERROR ${what} ${lastLine(reason)}`)
  }

  // 대상을 실패 job 목록으로 푼다
  let where: Where
  let jobs: FailedJob[] = []
  let external: External[] = []
  let prForExternal: Pr | undefined
  let pending: string[] = []
  let label: string
  let required: string[] | null = null
  const attempts = new Map<string, number>()
  if (scope || target.kind === "branch" || target.kind === "pr") {
    const fields = "number,url,headRefOid,baseRefName,statusCheckRollup" + (scope ? ",headRefName,isCrossRepository" : "")
    const number = target.kind === "pr" ? target.number : scope?.pr?.toString()
    if (scope?.pr && number && Number(number) !== scope.pr) {
      out(`REFUSED 지시서에 연결된 PR #${scope.pr} 의 CI 작업만 다시 돌릴 수 있다`)
      return 1
    }
    const pr = ghJson<Pr>(["pr", "view", ...(number ? [number] : []), "--json", fields], { cwd: top, cache: false, repoFromCwd: true })
    if (!pr.ok) {
      fail("PR 조회", pr.error)
      return 1
    }
    if (scope && ((scope.branch !== undefined && pr.data.headRefName !== scope.branch) || pr.data.isCrossRepository !== false || (number && pr.data.number !== Number(number)))) {
      out("REFUSED 이 워크트리의 작업 PR 을 확인하지 못했다")
      return 1
    }
    const at = apiTarget(pr.data.url)
    if (!at) {
      fail("PR 조회", `PR 주소를 읽지 못했다: ${pr.data.url}`)
      return 1
    }
    where = at
    label = `#${pr.data.number}`
    prForExternal = { ...pr.data, statusCheckRollup: withoutSuperseded(pr.data, where, top) }
    ;({ failedJobs: jobs, external, pending } = splitChecks(prForExternal.statusCheckRollup, pr.data.headRefOid, where.host, where.slug))
    if (target.kind === "job" || target.kind === "job-id") {
      jobs = jobs.filter(({ job, run }) => job === target.job && (target.kind === "job-id" || (target.host === where.host && target.slug === where.slug && target.run === run)))
      if (!jobs.length) {
        out("REFUSED 이 작업 PR 의 실패 job 을 가리키는지 확인한다")
        return 1
      }
      label = `job ${target.job}`
      external = []
      pending = []
    }
    try {
      const names = requiredNames(main, where.host, where.slug, pr.data.baseRefName)
      if (names.ok) required = names.names
    } catch {
      /* 필수 여부를 모르면 표시만 뺀다 */
    }
  } else {
    if (target.kind === "job") where = { host: target.host, slug: target.slug }
    else {
      const repo = ghJson<{ url: string }>(["repo", "view", "--json", "url"], { cwd: top, cache: false, repoFromCwd: true })
      const at = repo.ok ? apiTarget(repo.data.url) : null
      if (!at) {
        fail("저장소 조회", repo.ok ? `저장소 주소를 읽지 못했다: ${repo.data.url}` : repo.error)
        return 1
      }
      where = at
    }
    const job = api<Job>(where, `actions/jobs/${target.job}`, top)
    if (!job.ok) {
      fail("job 조회", job.error)
      return 1
    }
    label = `job ${job.data.id}`
    attempts.set(String(job.data.id), job.data.run_attempt ?? 1)
    if (job.data.status !== "completed") pending = [job.data.name]
    else if (FAILED_CONCLUSIONS.includes((job.data.conclusion ?? "").toUpperCase())) {
      jobs = [{ name: job.data.name, conclusion: (job.data.conclusion ?? "").toUpperCase(), url: job.data.html_url, run: String(job.data.run_id), job: String(job.data.id) }]
    }
  }

  // 실패 job 마다 로그를 받아 고른 줄을 보인다
  const dir = jobs.length > 0 ? logDir(top) : ""
  for (const job of jobs) {
    const optional = required && !required.includes(job.name) ? " (필수 아님)" : ""
    out(`JOB ${job.name} ${job.conclusion} ${job.url}${optional}`)
    const got = readJobLog(top, where.host, where.slug, job.job)
    if (got.code !== 0) {
      fail("로그 받기", got.stderr || got.stdout)
      continue
    }
    const clean = cleanLog(got.stdout)
    const picked = pickLines(clean)
    if (picked.tail) out(`  (고를 줄이 없어 끝 ${picked.lines.length}줄)`)
    for (const line of picked.lines) out(`  ${line}`)
    const file = join(dir, `${job.job}.log`)
    try {
      makeFolder(dir)
      writeFileSync(file, clean)
      out(`LOG ${file}`)
    } catch (e) {
      fail("로그 저장", (e as Error).message)
    }
  }
  const outputs = prForExternal && externalOutputs(prForExternal, external, where, top)
  for (const row of external) {
    out(`EXTERNAL ${row.name} ${row.url}`)
    for (const line of outputs?.get(row) ?? []) out(`  ${line}`)
  }
  for (const name of pending) out(`PENDING ${name}`)
  if (jobs.length === 0 && external.length === 0) {
    out(`NO-FAILED ${label} 진행 중 ${pending.length}`)
    return failed ? 1 : 3
  }

  // --rerun: 실행마다 끝나기를 기다렸다가 다시 돌린다. 한도는 부른 때부터 잰 전체 시간이다
  if (values.rerun && jobs.length > 0) {
    const byRun = new Map<string, FailedJob[]>()
    for (const job of jobs) byRun.set(job.run, [...(byRun.get(job.run) ?? []), job])
    const left = new Map<string, { url: string; jobs: FailedJob[]; attempt: number }>()
    for (const [run, list] of byRun) {
      // 실패 job 들의 회차 가운데 가장 늦은 것. 하나라도 지금 회차에서 실패했으면 이미 다시 돌린 것이 아니다.
      // 다시 돌린 회차의 job 이 시작 전이면 롤업에 옛 회차의 실패 행이 남아 있어, 행 하나만 보면 행 차례에 따라 답이 갈린다
      let attempt = 0
      let readAll = true
      for (const failedJob of list) {
        let one = attempts.get(failedJob.job)
        if (one === undefined) {
          const job = api<Job>(where, `actions/jobs/${failedJob.job}`, top)
          if (!job.ok) {
            fail("job 조회", job.error)
            readAll = false
            break
          }
          one = job.data.run_attempt ?? 1
        }
        attempt = Math.max(attempt, one)
      }
      if (!readAll) continue
      const info = api<Run>(where, `actions/runs/${run}`, top)
      if (!info.ok) {
        fail("실행 조회", info.error)
        continue
      }
      if (attempt < (info.data.run_attempt ?? 1)) {
        out(`ALREADY ${info.data.html_url}`)
        continue
      }
      left.set(run, { url: info.data.html_url, jobs: list, attempt })
    }
    const deadline = started + maxWait * 1000
    const lastError = new Map<string, string>()
    const poll = Number(process.env.ORCH_CI_LOG_POLL_MS) > 0 ? Number(process.env.ORCH_CI_LOG_POLL_MS) : DEFAULT_POLL_MS
    let first = true
    while (left.size > 0) {
      if (!first) {
        if (Date.now() >= deadline) break
        sleep(Math.min(poll, deadline - Date.now()))
      }
      first = false
      for (const [run, entry] of left) {
        const info = api<Run>(where, `actions/runs/${run}`, top)
        // 조회 실패 한 번으로 포기하지 않고 다음 조회에서 다시 본다. 한도까지 실패하면 오류로 끝낸다
        if (!info.ok) {
          lastError.set(run, info.error)
          continue
        }
        lastError.delete(run)
        if (entry.attempt < (info.data.run_attempt ?? 1)) {
          out(`ALREADY ${info.data.html_url}`)
          left.delete(run)
          continue
        }
        if (info.data.status !== "completed") continue
        left.delete(run)
        if (scope) {
          const current = workerRerunScope(main, top)
          if (!current || current.dispatch !== scope.dispatch || current.branch !== scope.branch || current.pr !== scope.pr) {
            out(`REFUSED ${REFUSED}`)
            return 1
          }
        }
        const path = target.kind === "job" || target.kind === "job-id" ? `actions/jobs/${entry.jobs[0].job}/rerun` : `actions/runs/${run}/rerun-failed-jobs`
        let posted
        try {
          posted = guarded(
            { kind: "rerun", cwd: top, repo: where, run: String(run), number: prForExternal?.number, oid: prForExternal?.headRefOid, detail: path },
            () => gh(["api", "-X", "POST", "--hostname", where.host, `repos/${where.slug}/${path}`], { cwd: top, cache: false, timeoutMs: NO_LIMIT_MS }),
            (r) => (r.code === 0 ? "accepted" : "unknown"),
          )
        } catch (error) {
          if (!(error instanceof WriteHeld)) throw error
          out("REFUSED " + error.message)
          return 1
        }
        if (posted.code !== 0) {
          fail("다시 돌리기", posted.stderr || posted.stdout)
          continue
        }
        out(`RERUN ${entry.url} ${entry.jobs.map((job) => job.name).join(",")}`)
      }
    }
    for (const [run, error] of lastError) {
      fail("실행 조회", error)
      left.delete(run)
    }
    if (left.size > 0) {
      waiting = true
      for (const entry of left.values()) out(`WAITING ${entry.url}`)
      out(`NEXT ${["orch", "ci", "log", ...argv].map((word) => (/^[\w./:=-][\w./:#=-]*$/u.test(word) ? word : shQuote(word))).join(" ")}`)
    }
  }
  return failed ? 1 : waiting ? 3 : 0
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
