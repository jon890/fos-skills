// 포트 밖에서 GitHub 를 직접 부르는 함수. 배포 조회, base workflow 조회, Project 에 이슈 넣기처럼 포트 메서드로 두지 않는 호출을 여기 모은다(설계의 "포트 밖 직접 호출").
// 테스트는 withOutside 로 대신할 함수를 준다.

import { AsyncLocalStorage } from "node:async_hooks"
import { gh, ghJson, ghBin } from "./gh-call.ts"
import { storedGitHubLogin } from "./gh-options.ts"
import { run, NO_LIMIT_MS } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import type { CiCheck } from "../../core/checks.ts"

export type Outside = {
  reviewRequest(host: string, args: string[]): RunResult
  refreshPage(query: string | null, cwd: string, timeoutMs: number, host: string, hostLoginOnly?: boolean): RunResult
  // 한도 카운터의 지금 헤더를 읽는 실제 조회 하나(doctor/gh-usage-report.ts). 한도를 1 쓴다. 막힌 때에도 헤더를 보려고 한도 초과 표시, 남길 몫, 캐시를 거치지 않는다
  counterHead(query: string[], cwd: string): RunResult
  // 보드 새로 고침이 이슈를 닫을 때 쓰는 REST 호출 하나. args 는 `gh api` 뒤의 인자이고 출력은 응답 머리말과 본문이다
  refreshRest(args: readonly string[], cwd: string, timeoutMs: number): RunResult
  // 배포 workflow 의 최근 실행(머지 뒤 마무리 queue/finish-pr.ts, 보드 동기화, 후속 일). 출력은 gh 의 JSON 글 그대로다. timeoutMs 는 준 때만 넘긴다
  deployRuns(q: { branch: string; workflow: string }, read: { cwd: string; timeoutMs?: number }): RunResult
  // 상주 루프의 base workflow 실패 조회(체크 알림 loop/steps/ci.ts, 클라우드 PR loop/steps/cloud-notices.ts)
  baseWorkflowFailed: typeof baseWorkflowFailed
  // 이슈를 GitHub Project 에 넣는다(lib/board/issues.ts). 출력은 gh 결과 그대로다
  projectItemAdd(project: { owner: string; number: string }, url: string, read: { cwd: string }): RunResult
}

const real: Outside = {
  reviewRequest: (host, [api, endpoint, ...args]) => gh([api, endpoint, "--hostname", host, ...args], { cache: false }),
  // 예약 하나가 실제 요청 하나와 맞도록 자동 페이지 순회와 거절 뒤 확인 호출을 하지 않는다.
  refreshPage: (query, cwd, timeoutMs, host, hostLoginOnly) =>
    run([ghBin(), "api", "--hostname", host, "-i", ...(query === null ? ["rate_limit"] : ["graphql", "-f", "query=" + query])], {
      cwd,
      timeoutMs,
      killSignal: "SIGKILL",
      ...(hostLoginOnly ? { env: storedGitHubLogin } : {}),
    }),
  counterHead: (query, cwd) => run([ghBin(), "api", "--hostname", "github.com", "-i", ...query], { cwd, timeoutMs: 15_000 }),
  // 이슈 닫기는 github.com 이슈만 다룬다. 다른 호스트의 저장소는 이슈를 조회하지 않아 부를 일이 없다
  refreshRest: (args, cwd, timeoutMs) => run([ghBin(), "api", "--hostname", "github.com", "-i", ...args], { cwd, timeoutMs, killSignal: "SIGKILL" }),
  deployRuns: (q, read) =>
    gh(["run", "list", "--branch", q.branch, "--workflow", q.workflow, "--limit", "15", "--json", "headSha,status,conclusion"], {
      cwd: read.cwd,
      ...(read.timeoutMs === undefined ? {} : { timeoutMs: read.timeoutMs }),
    }),
  baseWorkflowFailed,
  projectItemAdd: (project, url, read) =>
    gh(["project", "item-add", project.number, "--owner", project.owner, "--url", url, "--format", "json"], { cwd: read.cwd, cache: false, timeoutMs: NO_LIMIT_MS }),
}
const stubs = new AsyncLocalStorage<Partial<Outside>>()

export function withOutside<T>(stub: Partial<Outside>, action: () => T): T {
  return stubs.run(stub, action)
}

export function outside(): Outside {
  return { ...real, ...stubs.getStore() }
}

// base 의 최신 완료된 push 실행이 최근에 실패했는지 본다. lib/github/gh-budget.ts 의 REST GET 공유 캐시를 쓴다.
// 모든 실패 체크가 같은 workflow 의 base 실패로 설명될 때만 worker 전달을 막는다. 6시간이 지난 실패나 시각이 없는 응답은 제외한다.
export const BASE_FAILURE_MAX_AGE_MS = 6 * 60 * 60 * 1000

export function baseWorkflowFailed(repo: string, host: string, slug: string, base: string, checks: readonly CiCheck[], read: typeof ghJson = ghJson, now = Date.now()): boolean {
  if (checks.length === 0) return false
  return checks.every((check) => {
    let url: URL
    try {
      url = new URL(check.url ?? "")
    } catch {
      return false
    }
    const match = /^\/([^/]+\/[^/]+)\/actions\/runs\/([0-9]+)(?:\/|$)/u.exec(url.pathname)
    if (url.host !== host || !match || match[1] !== slug) return false
    const run = read<{ workflow_id?: number }>(["api", "--hostname", host, `repos/${slug}/actions/runs/${match[2]}`], { cwd: repo })
    if (!run.ok || !Number.isSafeInteger(run.data?.workflow_id) || Number(run.data.workflow_id) <= 0) return false
    const latest = read<{ workflow_runs?: { status?: string; conclusion?: string; updated_at?: string }[] }>(
      ["api", "--hostname", host, `repos/${slug}/actions/workflows/${run.data.workflow_id}/runs?branch=${encodeURIComponent(base)}&event=push&status=completed&per_page=1`],
      { cwd: repo },
    )
    const row = latest.ok ? latest.data?.workflow_runs?.[0] : null
    const age = now - Date.parse(row?.updated_at ?? "")
    return row?.status === "completed" && age >= 0 && age <= BASE_FAILURE_MAX_AGE_MS && ["failure", "timed_out", "action_required", "startup_failure", "stale"].includes(row.conclusion ?? "")
  })
}
